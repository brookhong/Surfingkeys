import CursorPrompt from '../../src/content_scripts/common/cursorPrompt.js';
import KeyboardUtils from '../../src/content_scripts/common/keyboardUtils.js';

jest.mock('../../src/content_scripts/common/utils.js', () => ({
    createElementWithContent: (tag, content, attrs) => {
        const el = globalThis.document.createElement(tag);
        if (content) {
            el.innerHTML = content;
        }
        Object.entries(attrs || {}).forEach(([k, v]) => el.setAttribute(k, v));
        return el;
    },
    setSanitizedContent: (el, str) => { el.innerHTML = str; },
    locateFocusNode: () => ({ top: 0, left: 0, height: 0 }),
    scrollIntoViewIfNeeded: () => {},
}));

// the mode stack is how the prompt takes the keys; what it offers to complete is
// decided before any of that
jest.mock('../../src/content_scripts/common/mode.js', () => {
    function Mode() {
        this.listeners = {};
        this.active = false;
        this.addEventListener = (name, fn) => { this.listeners[name] = fn; return this; };
        this.enter = () => { this.active = true; };
        this.exit = () => { this.active = false; };
    }
    Mode.handleMapKey = () => {};
    return { __esModule: true, default: Mode };
});

describe('cursorPrompt candidates', () => {
    let input;

    /*
     * `typed` is what the user types AFTER the prompt opens, which is what narrows the
     * list: the prompt takes its match start from the cursor it was activated at.
     *
     * Nothing is offered when the element is detached -- that is how the prompt shows
     * an empty list, and its children are whatever it last rendered.
     */
    const render = (data, maxItems, keyOf, typed) => {
        const prompt = new CursorPrompt((c) => `<div>${c}</div>`, (elm) => elm.innerText,
            undefined, { maxItems, keyOf });
        input.value = "/";
        input.setSelectionRange(1, 1);
        prompt.activate(input, data);
        if (typed) {
            input.value = `/${typed}`;
            input.setSelectionRange(input.value.length, input.value.length);
            prompt.onKeyUp({});
        }
        return prompt.element.isConnected
            ? Array.from(prompt.element.children).map((d) => d.textContent)
            : [];
    };

    beforeEach(() => {
        document.body.innerHTML = '<input id="input">';
        input = document.querySelector('#input');
    });

    /*
     * The list is drawn at the cursor with no height of its own, so it is bounded --
     * but a prompt completing a fixed menu asks for a bound that fits it. Cut one
     * entry off such a menu and that command cannot be found at all.
     */
    test('offers every candidate of a menu that fits the limit', () => {
        const commands = ['agents', 'clear', 'clearPromptHistory', 'copy', 'permissions', 'provider'];

        expect(render(commands, 12)).toEqual(commands);
    });

    test('stops at the limit for a list that does not fit', () => {
        expect(render(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 3)).toEqual(['a', 'b', 'c']);
    });

    // the default suits a prompt filtering a large set, where five matches are already
    // a choice -- the emoji list is thousands of entries
    test('offers five without a limit of its own', () => {
        expect(render(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toHaveLength(5);
    });

    // a prompt wanting neither a limit nor a key of its own passes no options at all
    test('offers five with no options argument', () => {
        const prompt = new CursorPrompt((c) => `<div>${c}</div>`, (elm) => elm.innerText);
        input.value = "/";
        input.setSelectionRange(1, 1);
        prompt.activate(input, ['a', 'b', 'c', 'd', 'e', 'f', 'g']);

        expect(prompt.element.children).toHaveLength(5);
    });

    /*
     * A candidate that carries more than what is completed -- a command and what it
     * does -- is still found by its name, so reading the menu does not change what
     * typing narrows it to.
     */
    describe('a candidate with text beside the completion', () => {
        const commands = ['clear\tempty this conversation', 'copy\tput it in the clipboard'];

        test('matches on the key alone', () => {
            const keyOf = (c) => c.split("\t")[0];

            expect(render(commands, 12, keyOf, 'c')).toHaveLength(2);
            expect(render(commands, 12, keyOf, 'clipboard')).toHaveLength(0);
        });

        // what an emoji is searched by is its name, which sits beside the codepoints
        // being completed
        test('matches the whole candidate without a key', () => {
            expect(render(commands, 12, undefined, 'clipboard')).toHaveLength(1);
        });
    });

    /*
     * A list fetched on demand is not there while it loads: what is typed meanwhile
     * narrows it once it arrives, and one arriving after the prompt was closed is not
     * drawn over whatever the user went on to.
     */
    describe('a list that is still loading', () => {
        const open = () => {
            let arrive;
            const prompt = new CursorPrompt((c) => `<div>${c}</div>`, (elm) => elm.innerText,
                () => new Promise((resolve) => { arrive = resolve; }));
            input.value = " ";
            input.setSelectionRange(1, 1);
            prompt.activate(input);
            return { prompt, arrive: async (list) => { arrive(list); await Promise.resolve(); } };
        };

        test('is narrowed by what was typed while it loaded', async () => {
            const { prompt, arrive } = open();
            input.value = " son";
            input.setSelectionRange(4, 4);
            expect(() => prompt.onKeyUp({})).not.toThrow();

            await arrive(['opus', 'sonnet']);

            expect(Array.from(prompt.element.children).map((d) => d.textContent)).toEqual(['sonnet']);
        });

        test('is not shown once the prompt was closed', async () => {
            const { prompt, arrive } = open();
            prompt.close();

            await arrive(['opus', 'sonnet']);

            expect(prompt.element.isConnected).toBe(false);
        });
    });

    /*
     * A prompt whose list is gone must not keep taking keys: Enter used to insert the
     * last candidate shown before the text stopped matching -- `:brookhong` became the
     * broken heart offered for `:bro`.
     */
    describe('a list that is not on screen', () => {
        const open = (threshold) => {
            const prompt = new CursorPrompt((c) => `<div>${c}</div>`, (elm) => elm.innerText);
            input.value = ":";
            input.setSelectionRange(1, 1);
            prompt.activate(input, ['broken heart'], threshold);
            return prompt;
        };
        const type = (prompt, typed) => {
            input.value = `:${typed}`;
            input.setSelectionRange(input.value.length, input.value.length);
            prompt.onKeyUp({});
        };

        test('ends the prompt once nothing matches', () => {
            const prompt = open(2);
            type(prompt, 'bro');
            expect(prompt.element.isConnected).toBe(true);

            type(prompt, 'broo');
            expect(prompt.element.isConnected).toBe(false);
            expect(prompt.mode.active).toBe(false);
        });

        test('ends the prompt when the cursor leaves the match', () => {
            const prompt = open(2);
            type(prompt, 'bro');
            input.setSelectionRange(0, 0);
            prompt.onKeyUp({});

            expect(prompt.mode.active).toBe(false);
        });

        // below the threshold nothing is shown yet, so Enter belongs to the page
        test('lets Enter through and ends the prompt', () => {
            jest.useFakeTimers();
            const prompt = open(2);
            type(prompt, 'b');
            const event = { sk_keyName: KeyboardUtils.encodeKeystroke("<Enter>") };
            prompt.mode.listeners.keydown(event);

            expect(event.sk_suppressed).toBeUndefined();
            jest.runAllTimers();
            expect(prompt.mode.active).toBe(false);
            expect(input.value).toBe(':b');
            jest.useRealTimers();
        });

        test('still waits for more typing below the threshold', () => {
            const prompt = open(2);
            type(prompt, 'b');

            expect(prompt.mode.active).toBe(true);
        });
    });
});
