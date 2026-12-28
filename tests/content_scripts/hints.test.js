import Mode from '../../src/content_scripts/common/mode.js';
import createHints from '../../src/content_scripts/common/hints.js';

jest.mock('../../src/content_scripts/common/runtime.js', () => ({
    RUNTIME: jest.fn(),
    dispatchSKEvent: jest.fn(),
    skEventName: (name) => 'surfingkeys:' + name,
    runtime: {
        conf: {
            editableSelector: "div.CodeMirror-scroll,div.ace_content",
            showModeStatus: false,
        },
    },
}));

describe('where the hints are mounted', () => {
    const LINKS = '<a href="#first">First link</a><a href="#second">Second link</a>';
    const RECT = { top: 10, left: 10, bottom: 30, right: 110, width: 100, height: 20 };
    let hints;

    // jsdom has no top layer: data-modal, data-popover-open and data-fullscreen stand for the
    // selectors. One that is unsupported throws, unless it is in :is(), which ignores it.
    let unsupported;
    const mockTopLayerSelectors = (proto, method) => {
        const original = proto[method];
        jest.spyOn(proto, method).mockImplementation(function(selector) {
            selector = selector.replace(/:is\(([^()]*)\)/g, (_, list) => {
                const known = list.split(/,\s*/).filter((s) => s !== unsupported);
                return known.length ? `:is(${known.join()})` : ':not(*)';
            });
            if (unsupported && selector.includes(unsupported)) {
                throw new SyntaxError(`'${selector}' is not a valid selector`);
            }
            return original.call(this, selector.replace(/:(modal|popover-open|fullscreen)\b/g, '[data-$1]'));
        });
    };

    beforeEach(() => {
        unsupported = null;
        mockTopLayerSelectors(Document.prototype, 'querySelectorAll');
        mockTopLayerSelectors(Element.prototype, 'closest');
        mockTopLayerSelectors(Element.prototype, 'matches');
        // jsdom does no layout, every element gets the same box
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(RECT);
        jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(RECT.width);
        jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(RECT.height);
        Range.prototype.getClientRects = () => [RECT];
        document.elementFromPoint = () => null;
        // jsdom leaves the computed opacity empty where a browser says 1
        document.head.innerHTML = '<style>* { opacity: 1; }</style>';

        Mode.checkEventListener(() => {});
        hints = createHints({ enter: jest.fn() }, { passFocus: jest.fn(), appendKeysForRepeat: jest.fn() }, {});
    });

    afterEach(() => {
        hints.exit();
        document.querySelectorAll('.surfingkeys_hints_host').forEach((host) => host.remove());
        delete Range.prototype.getClientRects;
        delete document.elementFromPoint;
        jest.restoreAllMocks();
    });

    // Opens hints for the page and returns the element they were added to
    const mountedIn = async (html, target = 'a') => {
        document.body.innerHTML = LINKS + html;
        expect(await hints.create(target, jest.fn())).toBeGreaterThan(1);
        return document.querySelector('.surfingkeys_hints_host').parentElement;
    };
    const byId = (id) => document.getElementById(id);

    test('the document, when there is no dialog', async () => {
        expect(await mountedIn('')).toBe(document.documentElement);
    });

    test.each([
        ['link hints', 'a'],
        ['text hints', /\b\w{4,}/g],
    ])('the document, when an open dialog is in a wrapper with visibility: hidden (%s)', async (_, target) => {
        expect(await mountedIn(
            '<div style="visibility: hidden"><dialog open><input placeholder="Hidden search"></dialog></div>',
            target
        )).toBe(document.documentElement);
    });

    test('the document, when an open dialog is in a wrapper with opacity: 0', async () => {
        expect(await mountedIn('<div style="opacity: 0"><dialog open></dialog></div>')).toBe(document.documentElement);
    });

    test('the open dialog that is visible but not modal', async () => {
        expect(await mountedIn('<dialog open id="dialog"></dialog>')).toBe(byId('dialog'));
    });

    test.each(['popover-open', 'fullscreen'])('the open dialog in an element that is %s, whatever wraps that', async (state) => {
        expect(await mountedIn(
            `<div style="opacity: 0"><div data-${state}><dialog open id="dialog"></dialog></div></div>`
        )).toBe(byId('dialog'));
    });

    test('the document, when the wrapper with opacity: 0 is itself in a popover', async () => {
        expect(await mountedIn(
            '<div data-popover-open><div style="opacity: 0"><dialog open></dialog></div></div>'
        )).toBe(document.documentElement);
    });

    test.each([
        ['is in a wrapper with visibility: hidden', '<div style="visibility: hidden"><dialog open></dialog></div>'],
        ['has opacity: 0', '<dialog open style="opacity: 0"></dialog>'],
    ])('the document, when the first of two dialogs that are not modal %s', async (_, hidden) => {
        expect(await mountedIn(`${hidden}<dialog open></dialog>`)).toBe(document.documentElement);
    });

    test('the modal dialog', async () => {
        expect(await mountedIn('<dialog open data-modal id="modal"></dialog>')).toBe(byId('modal'));
    });

    test('the modal dialog, even in a wrapper with opacity: 0, which the top layer ignores', async () => {
        expect(await mountedIn(
            '<div style="opacity: 0"><dialog open data-modal id="modal"></dialog></div>'
        )).toBe(byId('modal'));
    });

    test.each(['visibility: hidden', 'opacity: 0'])('the document, when the modal dialog itself has %s', async (style) => {
        expect(await mountedIn(`<dialog open data-modal style="${style}"></dialog>`)).toBe(document.documentElement);
    });

    test.each([
        ['hidden', '<div style="visibility: hidden"><dialog open></dialog></div>'],
        ['visible', '<dialog open></dialog>'],
    ])('the modal dialog, when a %s dialog that is not modal comes before it', async (_, before) => {
        expect(await mountedIn(`${before}<dialog open data-modal id="modal"></dialog>`)).toBe(byId('modal'));
    });

    test('the first open dialog, when the browser does not support :modal', async () => {
        unsupported = ':modal';
        expect(await mountedIn('<dialog open data-modal id="modal"></dialog>')).toBe(byId('modal'));
    });

    test.each(['first', 'second'])('the modal dialog on top, when it is the %s of two in the document', async (top) => {
        document.elementFromPoint = () => byId(top);
        expect(await mountedIn(
            `<dialog open data-modal id="first">${LINKS}</dialog><dialog open data-modal id="second">${LINKS}</dialog>`
        )).toBe(byId(top));
    });

    test('the inner one of two nested modal dialogs', async () => {
        document.elementFromPoint = () => byId('inner');
        expect(await mountedIn(
            `<dialog open data-modal id="outer">${LINKS}<dialog open data-modal id="inner">${LINKS}</dialog></dialog>`
        )).toBe(byId('inner'));
    });

    test('the last modal dialog in the document, when hit testing finds none', async () => {
        expect(await mountedIn(
            '<dialog open data-modal id="first"></dialog><dialog open data-modal id="second"></dialog>'
        )).toBe(byId('second'));
    });
});
