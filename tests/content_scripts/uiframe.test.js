/*
 * The relay in the top frame between content scripts and the frontend iframe
 * (uiframe.js). A window message carries no proof of who sent it -- a frame's page
 * script can post anything its content script can -- so nothing posted at this
 * window may reach the frontend or come back as an answer from it: the omnibar runs
 * commands such as `setProxy`, and the content side runs `executeUserCommand`.
 */
describe('ui host relay', () => {
    const EXTENSION = 'chrome-extension://surfingkeys';

    let sendMessage;
    let toTopContent;
    let uiHost;
    let ifr;
    let toFrontend;

    beforeEach(() => {
        document.documentElement.innerHTML = '<head></head><body></body>';
        sendMessage = jest.fn();
        global.chrome = {
            runtime: {
                getURL: (path) => `${EXTENSION}/${path.replace(/^\//, '')}`,
                onMessage: {addListener: jest.fn()},
                sendMessage,
            },
        };
        let createUiHost;
        jest.isolateModules(() => {
            createUiHost = require('../../src/content_scripts/uiframe.js').default;
        });
        toTopContent = jest.fn();
        createUiHost({}, (host) => { uiHost = host; }, toTopContent);
        uiHost = document.documentElement.lastElementChild;
        ifr = uiHost.shadowRoot.querySelector('iframe');
        // jsdom gives an iframe inside a shadow root no window, and the checks are
        // against a real one: borrow it from a plain iframe
        const donor = document.createElement('iframe');
        document.body.appendChild(donor);
        const frontendWindow = donor.contentWindow;
        Object.defineProperty(ifr, 'contentWindow', {get: () => frontendWindow});
        toFrontend = jest.spyOn(frontendWindow, 'postMessage').mockImplementation(() => {});
        // the relay starts listening once the frontend has loaded
        ifr.dispatchEvent(new Event('load'));
        toFrontend.mockClear();
    });

    const post = (data, {origin = window.location.origin, source = window} = {}) => {
        window.dispatchEvent(new MessageEvent('message', {data, origin, source}));
    };
    const frontendGot = () => toFrontend.mock.calls.map((c) => c[0].surfingkeys_frontend_data);
    const relayedToFrames = () => sendMessage.mock.calls
        .map((c) => c[0])
        .filter((m) => m.action === 'relayToFrame');
    const setProxy = {toFrontend: true, action: 'executeCommand', cmdline: 'setProxyMode always'};

    it('ignores a command page script posts at the top window', () => {
        post({surfingkeys_uihost_data: setProxy});
        expect(frontendGot()).toEqual([]);
    });

    it('ignores a command a child frame posts, whatever origin it claims in the data', () => {
        post({surfingkeys_uihost_data: {...setProxy, origin: EXTENSION}}, {origin: 'https://ads.example'});
        expect(frontendGot()).toEqual([]);
    });

    it('forwards what the top frame\'s content script hands it directly', () => {
        uiHost.receiveFromTop(setProxy);
        expect(frontendGot()).toEqual([setProxy]);
    });

    it('forwards what a child frame sent through the background', () => {
        uiHost.receiveFromFrame(setProxy, 3, 'd3');
        expect(frontendGot()).toEqual([setProxy]);
    });

    it('takes no answer for the content side from page script', () => {
        uiHost.receiveFromTop({toFrontend: true, action: 'openOmnibar'});
        toTopContent.mockClear();

        post({surfingkeys_uihost_data: {toContent: true, action: 'executeUserCommand', name: 'x'}});
        expect(toTopContent).not.toHaveBeenCalled();
    });

    it('takes no answer from a frame posing as the frontend but not of its origin', () => {
        uiHost.receiveFromTop({toFrontend: true, action: 'openOmnibar'});
        toTopContent.mockClear();

        // what a page that pointed the frontend iframe at a page of its own could do
        post({surfingkeys_uihost_data: {toContent: true, action: 'executeUserCommand'}},
            {origin: 'https://evil.example', source: ifr.contentWindow});
        expect(toTopContent).not.toHaveBeenCalled();
    });

    it('takes no answer from a sandboxed frame, whose origin is "null"', () => {
        uiHost.receiveFromTop({toFrontend: true, action: 'openOmnibar'});
        toTopContent.mockClear();

        post({surfingkeys_uihost_data: {toContent: true, action: 'executeUserCommand'}},
            {origin: 'null', source: ifr.contentWindow});
        expect(toTopContent).not.toHaveBeenCalled();
    });

    it('delivers the frontend\'s answer to the frame that is using it', () => {
        uiHost.receiveFromTop({toFrontend: true, action: 'openOmnibar'});
        expect(toTopContent).toHaveBeenCalledWith(expect.objectContaining({action: 'activated'}));

        const answer = {toContent: true, action: 'getPageText', id: 'q1'};
        post({surfingkeys_uihost_data: answer}, {origin: EXTENSION, source: ifr.contentWindow});
        expect(toTopContent).toHaveBeenLastCalledWith(answer);
    });

    it('answers a child frame through the background, by the document it named', () => {
        uiHost.receiveFromFrame({toFrontend: true, action: 'openOmnibar'}, 3, 'd3');
        const answer = {toContent: true, action: 'getPageText', id: 'q1'};
        post({surfingkeys_uihost_data: answer}, {origin: EXTENSION, source: ifr.contentWindow});

        expect(relayedToFrames()).toEqual([
            expect.objectContaining({frameId: 3, documentId: 'd3', message: expect.objectContaining({action: 'activated'})}),
            expect.objectContaining({frameId: 3, documentId: 'd3', message: answer}),
        ]);
        expect(toTopContent).not.toHaveBeenCalledWith(answer);
    });

    it('moves the frontend from the top frame to a child frame that opens it', () => {
        uiHost.receiveFromTop({toFrontend: true, action: 'openOmnibar'});
        uiHost.receiveFromFrame({toFrontend: true, action: 'openFinder'}, 3, 'd3');

        expect(toTopContent).toHaveBeenLastCalledWith(expect.objectContaining({action: 'deactivated'}));
        expect(relayedToFrames().map((m) => m.message.action)).toEqual(['activated']);
    });
});
