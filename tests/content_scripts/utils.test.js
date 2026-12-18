import { scrollIntoViewIfNeeded } from '../../src/content_scripts/common/utils.js';

describe('scrollIntoViewIfNeeded', () => {
    // Firefox has no Element.scrollIntoViewIfNeeded, so the fallback is what it runs
    const outOfView = () => {
        const el = document.createElement('span');
        el.getBoundingClientRect = () => ({ top: 5000, bottom: 5020, left: 0, right: 100, width: 100, height: 20 });
        el.scrollIntoView = jest.fn();
        document.body.appendChild(el);
        return el;
    };

    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('centers an element below the viewport, as Chrome does', () => {
        const el = outOfView();

        scrollIntoViewIfNeeded(el, true);

        expect(el.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    });

    test('does not scroll an element already in view', () => {
        const el = outOfView();
        el.getBoundingClientRect = () => ({ top: 10, bottom: 30, left: 0, right: 100, width: 100, height: 20 });

        scrollIntoViewIfNeeded(el, true);

        expect(el.scrollIntoView).not.toHaveBeenCalled();
    });
});
