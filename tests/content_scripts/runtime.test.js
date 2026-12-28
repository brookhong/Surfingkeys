import { RUNTIME } from '../../src/content_scripts/common/runtime.js';

describe('RUNTIME', () => {
    // No key handler runs in the MV3 user script world, so nothing sets
    // RUNTIME.repeats there before a snippet's first call.
    test('sends repeats on the first call when no key handler has set it', () => {
        const sendMessage = jest.fn();
        global.chrome = { runtime: { sendMessage } };

        RUNTIME('moveTab', { step: -1 });
        RUNTIME('moveTab', { step: -1 });

        expect(sendMessage.mock.calls.map(([message]) => message.repeats)).toEqual([1, 1]);
    });
});
