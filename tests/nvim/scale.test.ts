import initScreen from 'src/nvim/screen';
import { getDefaultSettings } from 'src/nvim/renderer';
import type Nvim from 'src/nvim/Nvim';

test('a fractional zoom change keeps grid pixels, cursor and mouse in sync', () => {
    const host = document.createElement('div');
    const original = window.devicePixelRatio;
    const queries: MediaQueryList[] = [];
    const disconnect = jest.fn();
    const saved = {
        ResizeObserver: window.ResizeObserver,
        OffscreenCanvas: window.OffscreenCanvas,
        matchMedia: window.matchMedia,
    };
    Object.assign(window, {
        devicePixelRatio: 1,
        ResizeObserver: class { observe() {} disconnect = disconnect; },
        OffscreenCanvas: class { getContext() { return {}; } },
        matchMedia: (media: string) => {
            const query = Object.assign(new EventTarget(), { media }) as MediaQueryList;
            queries.push(query);
            return query;
        },
    });
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
    jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => 8 * window.devicePixelRatio);
    jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => 16 * window.devicePixelRatio);
    Object.defineProperties(host, {
        clientWidth: { get: () => 800 / window.devicePixelRatio },
        clientHeight: { get: () => 400 / window.devicePixelRatio },
    });
    const nvim = { uiAttach: jest.fn(), uiTryResize: jest.fn(), uiDetach: jest.fn(), on: jest.fn(), off: jest.fn() };
    try {
        const screen = initScreen({
            nvim: nvim as unknown as Nvim,
            settings: { ...getDefaultSettings(), element: host },
        });
        screen.uiAttach();
        expect(nvim.uiAttach).toHaveBeenCalledWith(100, 25, { ext_linegrid: true });
        const [grid, cursor] = host.querySelectorAll('canvas');
        expect(queries[0].media).toBe('(resolution: 1dppx)');
        Object.assign(window, { devicePixelRatio: 1.25 });
        queries[0].dispatchEvent(new Event('change'));
        expect(queries[1].media).toBe('(resolution: 1.25dppx)');
        expect(host.style.transform).toBe('');
        expect(grid.width).toBe(800);
        expect(grid.style.width).toBe('640px');
        expect(cursor.width).toBe(30);
        expect(cursor.style.width).toBe('24px');
        expect(nvim.uiTryResize).toHaveBeenCalledWith(80, 20);
        jest.spyOn(grid, 'getBoundingClientRect').mockReturnValue({ left: 40, top: 60 } as DOMRect);
        expect(screen.screenCoords(56, 76)).toEqual([2, 1]);
        expect(screen.cellCount(16, 16)).toEqual([2, 1]);
        screen.uiDetach();
        expect(disconnect).toHaveBeenCalled();
    } finally {
        jest.restoreAllMocks();
        Object.assign(window, saved, { devicePixelRatio: original });
    }
});
