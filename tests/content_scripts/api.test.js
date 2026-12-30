import createAPI from '../../src/content_scripts/common/api.js';
import Trie from '../../src/content_scripts/common/trie';
import KeyboardUtils from '../../src/content_scripts/common/keyboardUtils';

jest.mock('../../src/content_scripts/common/runtime.js', () => ({
    RUNTIME: jest.fn(),
    dispatchSKEvent: jest.fn(),
    skEventName: (name) => 'surfingkeys:' + name,
    runtime: { conf: {} },
}));

describe('unmapAllExcept', () => {
    const modeWith = () => ({ mappings: new Trie(), map_node: null });
    let normal;
    let insert;
    let api;

    beforeEach(() => {
        normal = modeWith();
        insert = modeWith();
        api = createAPI({}, insert, normal, {}, {}, {}, {});
    });

    test('keeps a key whose insert-mode mapping is only the first key of a longer one', () => {
        normal.mappings.add(KeyboardUtils.encodeKeystroke('j'), { code: jest.fn() });
        // imap("jk", ...) leaves "j" as an interior node of the insert trie, with no meta
        insert.mappings.add(KeyboardUtils.encodeKeystroke('jk'), { code: jest.fn() });

        expect(() => api.unmapAllExcept(['j'])).not.toThrow();

        expect(normal.mappings.find(KeyboardUtils.encodeKeystroke('j')).meta.code).toEqual(expect.any(Function));
        expect(insert.mappings.find(KeyboardUtils.encodeKeystroke('jk'))).toBeUndefined();
    });
});

describe('addSearchAlias', () => {
    const modeWith = () => ({ mappings: new Trie(), map_node: null });
    let normal;
    let visual;
    let front;
    let api;
    const mapped = (mode, keys) => !!mode.mappings.find(KeyboardUtils.encodeKeystroke(keys))?.meta;
    const parser = () => [];

    beforeEach(() => {
        normal = modeWith();
        visual = modeWith();
        front = { addSearchAlias: jest.fn() };
        api = createAPI({}, modeWith(), normal, {}, visual, front, {});
    });

    test('reads an object as the 4th argument as the options form', () => {
        api.addSearchAlias('x', 'example', 'https://x.test/?q=', {
            searchLeaderKey: 'z',
            suggestionUrl: 'https://x.test/ac?q=',
            suggestionParser: parser,
            onlyThisSiteKey: 'q',
            faviconUrl: 'https://x.test/favicon.ico',
        });

        expect(front.addSearchAlias).toHaveBeenCalledWith('x', 'example', 'https://x.test/?q=', 'https://x.test/ac?q=', parser,
            { favicon_url: 'https://x.test/favicon.ico', skipMaps: undefined });
        for (const keys of ['zx', 'zqx', 'zX', 'zqX']) {
            expect(mapped(normal, keys)).toBe(true);
            expect(mapped(visual, keys)).toBe(true);
        }
        expect(mapped(normal, 'ox')).toBe(true);
        expect(mapped(normal, 'sx')).toBe(false);
    });

    test('still reads the positional form', () => {
        const options = { favicon_url: 'https://x.test/favicon.ico' };
        api.addSearchAlias('x', 'example', 'https://x.test/?q=', 'z', 'https://x.test/ac?q=', parser, 'q', options);

        expect(front.addSearchAlias).toHaveBeenCalledWith('x', 'example', 'https://x.test/?q=', 'https://x.test/ac?q=', parser, options);
        expect(mapped(normal, 'zx')).toBe(true);
        expect(mapped(normal, 'zqx')).toBe(true);
    });

    test('reads a null 4th argument as the positional form, with the default keys', () => {
        api.addSearchAlias('x', 'example', 'https://x.test/?q=', null, 'https://x.test/ac?q=', parser);

        expect(front.addSearchAlias).toHaveBeenCalledWith('x', 'example', 'https://x.test/?q=', 'https://x.test/ac?q=', parser, undefined);
        expect(mapped(normal, 'sx')).toBe(true);
        expect(mapped(normal, 'sox')).toBe(true);
    });

    test('uses the default keys when the options leave them out', () => {
        api.addSearchAlias('x', 'example', 'https://x.test/?q=', {});

        expect(mapped(normal, 'sx')).toBe(true);
        expect(mapped(normal, 'sox')).toBe(true);
        expect(mapped(normal, 'ox')).toBe(true);
    });

    test('skipMaps registers the engine but maps no keys, in either form', () => {
        api.addSearchAlias('x', 'example', 'https://x.test/?q=', { skipMaps: true });
        api.addSearchAlias('y', 'other', 'https://y.test/?q=', 's', undefined, undefined, 'o', { skipMaps: true });

        expect(front.addSearchAlias).toHaveBeenCalledTimes(2);
        for (const keys of ['sx', 'sox', 'ox', 'sy', 'soy', 'oy']) {
            expect(mapped(normal, keys)).toBe(false);
        }
    });
});
