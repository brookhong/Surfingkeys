import { LOG } from '../common/utils.js';
import { RUNTIME } from './common/runtime.js';
import {
    getBrowserName,
    getDocumentOrigin,
    getExtensionOrigin,
} from './common/utils.js';

function createUiHost(browser, onload, toTopContent) {
    var uiHost = document.createElement("div");
    uiHost.style.display = "block";
    uiHost.style.opacity = 1;
    // #2487 Firefox still has the bug.
    uiHost.style.colorScheme = getBrowserName() === "Firefox" ? "light" : "auto";
    var frontEndURL = chrome.runtime.getURL('pages/frontend.html');
    var ifr = document.createElement("iframe");
    ifr.setAttribute('allowtransparency', true);
    ifr.setAttribute('frameborder', 0);
    ifr.setAttribute('scrolling', "no");
    ifr.setAttribute('class', "sk_ui");
    ifr.setAttribute('src', frontEndURL);
    ifr.setAttribute('title', "Surfingkeys");
    ifr.style.position = "fixed";
    ifr.style.left = 0;
    ifr.style.bottom = 0;
    ifr.style.width = "100%";
    ifr.style.height = 0;
    ifr.style.zIndex = 2147483647;
    uiHost.attachShadow({ mode: 'open' });
    uiHost.shadowRoot.appendChild(ifr);

    const extensionOrigin = getExtensionOrigin();

    /*
     * Who may talk to the frontend, and how each is answered. Nothing a page can
     * post is honoured: a window message carries no proof of who sent it, since a
     * frame's content script and its page script share the window -- and a secret
     * put in one is read by every listener on that window, the page's included.
     *
     * - The frontend is the one sender a message can be checked for: it is an
     *   extension page, and `event.origin` cannot be forged.
     * - This frame's own content script calls in directly (`receiveFromTop`).
     * - A content script in a child frame goes through the background, which tells
     *   us its frameId (`receiveFromFrame`), and is answered the same way.
     */
    const topContent = {
        key: "top",
        deliver: toTopContent
    };
    function frameContent(frameId, documentId) {
        return {
            key: documentId || `frame:${frameId}`,
            deliver: (message) => RUNTIME('relayToFrame', { frameId, documentId, message })
        };
    }

    // what a content script asks of the frontend
    function fromContent(_message, from) {
        if (!_message || !_message.toFrontend) {
            return;
        }
        ifr.contentWindow.postMessage({surfingkeys_frontend_data: _message}, frontEndURL);
        if (['showStatus', 'showEditor', 'openOmnibar', 'openFinder', 'chooseTab'].indexOf(_message.action) !== -1) {
            if (!activeContent || activeContent.key !== from.key) {
                const reason = `${_message.action}@${performance.now()}`;
                if (activeContent) {
                    activeContent.deliver({ action: 'deactivated', reason });
                }
                activeContent = from;
                activeContent.deliver({ action: 'activated', reason });
            }
        }
    }
    uiHost.receiveFromTop = function(_message) {
        fromContent(_message, topContent);
    };
    uiHost.receiveFromFrame = function(_message, frameId, documentId) {
        fromContent(_message, frameContent(frameId, documentId));
    };

    function _onWindowMessage(event) {
        var _message = event.data && event.data.surfingkeys_uihost_data;
        if (_message === undefined) {
            return;
        }
        if (event.source !== ifr.contentWindow || event.origin !== extensionOrigin) {
            // page script, or a frame that should have come through the background
            return;
        }
        if (_message.action && _actions.hasOwnProperty(_message.action)) {
            _actions[_message.action](_message);
        } else if (_message.toContent) {
            // forward message to content
            if (activeContent) {
                activeContent.deliver(_message);
            }
        }
        event.stopImmediatePropagation();
    }

    // top -> frontend: origin
    // frontend -> top:
    // top -> top: apply user settings
    ifr.addEventListener("load", function() {
        this.contentWindow.postMessage({surfingkeys_frontend_data: {
            action: 'initFrontend',
            ack: true,
            winSize: [window.innerWidth, window.innerHeight],
            // what the frontend must declare to stay transparent over this page
            colorScheme: document.querySelector('meta[name="color-scheme"]')?.content,
            origin: getDocumentOrigin()
        }}, frontEndURL);

        window.addEventListener('message', _onWindowMessage, true);

    }, {once: true});

    var lastStateOfPointerEvents = "none", _origOverflowY;
    var _actions = {}, activeContent = null;
    _actions['initFrontendAck'] = function(response) {
        onload(uiHost);
    };
    _actions['setFrontFrame'] = function(response) {
        ifr.style.height = response.frameHeight;
        if (response.pointerEvents) {
            ifr.style.pointerEvents = response.pointerEvents;
        }
        if (response.pointerEvents === "none") {
            uiHost.blur();
            ifr.blur();
            // test with https://docs.google.com/ and https://web.whatsapp.com/
            if (lastStateOfPointerEvents !== response.pointerEvents && activeContent) {
                if (browser.getBackFocusFromFrontend) {
                    browser.getBackFocusFromFrontend();
                } else {
                    activeContent.deliver({ action: 'getBackFocus' });
                }
            }
            if (document.body) {
                document.body.style.animationFillMode = "";
                document.body.style.overflowY = _origOverflowY;
            }
        } else {
            if (browser.focusFrontend) {
                browser.focusFrontend(ifr);
            }
            if (document.body) {
                document.body.style.animationFillMode = "none";
                if (_origOverflowY === undefined) {
                    _origOverflowY = document.body.style.overflowY;
                }
                document.body.style.overflowY = 'visible';
            }
        }
        lastStateOfPointerEvents = response.pointerEvents;
    };

    uiHost.tryDetach = function() {
        ifr.contentWindow.postMessage({surfingkeys_frontend_data: {
            action: 'destroyFrontend',
            ack: true,
            origin: getDocumentOrigin()
        }}, frontEndURL);
    };
    _actions['destroyFrontendAck'] = function(response) {
        if (response.data === true) {
            toTopContent({ action: 'frontendDestroyed' });
            window.removeEventListener('message', _onWindowMessage, true);
            uiHost.remove();
        } else {
            LOG("warn", "frontend in use");
        }
    };
    document.documentElement.appendChild(uiHost);
}

export default createUiHost;
