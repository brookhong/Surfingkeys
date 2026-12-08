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
