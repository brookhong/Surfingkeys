import {
    NATIVE_HOST_NAME,
    NATIVE_LOCAL_PATH,
    filterByTitleOrUrl,
} from '../common/utils.js';
import llmClients from './llm.js';

function request(url, onReady, headers, data, onException) {
    headers = headers || {};
    const CHARTSET_RE = /(?:charset|encoding)\s*=\s*['"]? *([\w\-]+)/i;

    fetch(url, {
        method: (data !== undefined) ? "POST" : "GET",
        headers,
        body: data,
    }).then(res => {
        const cs = res.headers.get('content-type') ? res.headers.get('content-type').match(CHARTSET_RE) : [];

        return Promise.all([
            Promise.resolve(cs && cs.length > 1 ? cs[1] : "utf-8"),
            res.arrayBuffer()
        ])
    }).then(res => {
        const decoder = new TextDecoder(res[0]);
        const content = decoder.decode(res[1]);
        onReady(content);
    }).catch(exp => {
        onException && onException(exp);
    });
}

// Without a deadline, a host that stays alive but answers nothing leaves getSettings
// unanswered and the page runs no user settings at all.
const NATIVE_SETTINGS_TIMEOUT = 5000;

// Callbacks waiting on the read that is currently running, or null when none is.
let nativeSettingsWaiters = null;

// The long-lived connection to neovim, when this browser has one. Module-level
// because _save() reads the file too, from outside start()'s scope.
let nativeHost = null;

// Turns one native reply into onReady or onException. The nvim host wraps every
// reply as {status, res, id}; the Safari app answers with the payload itself.
function deliverNativeSettings(response, onReady, onException) {
    const reply = (response && response.res) || response;
    // status false means the host itself threw, so `res` is a STRING with no
    // `.error`. Checked first, or a lua error the host already named is reported as
    // an out-of-date server.lua.
    if (response && response.status === false) {
        onException(typeof reply === "string" && reply
            ? reply
            : "the native app failed to read the file");
    } else if (!reply) {
        onException("no response from the native app");
    } else if (reply.error) {
        onException(reply.error);
    } else if (typeof reply.data === "string") {
        onReady(reply.data);
    } else {
        onException("the native app did not return the file, please update it");
    }
}

// Asks the native app for ~/.surfingkeys.js, which the extension cannot read itself:
// Safari can fetch no file:// URL, and elsewhere the browser will not tell us where
// the user's home directory is.
//
// Over the neovim connection when there is one, so one process serves the editor and
// the read. sendNativeMessage is for Safari, whose host is its containing app; on
// Chrome and Firefox it would start `nvim --headless` once per read.
//
// Concurrent callers share one read, since a full settings load happens once per
// FRAME. Only OVERLAPPING reads are shared, so an edit to ~/.surfingkeys.js takes
// effect on the next page load.
//
// onException gets the native side's own message: no host, no such file, an old
// server.lua and no answer at all need different fixes.
function readNativeSettings(onReady, onException) {
    if (nativeSettingsWaiters) {
        nativeSettingsWaiters.push({onReady, onException});
        return;
    }
    const waiters = [{onReady, onException}];
    nativeSettingsWaiters = waiters;

    // Whichever of the deadline and the reply lands first ends the read for everyone:
    // a reply arriving afterwards must not hand the page settings it has been told it
    // is not getting. The waiter list is cleared before the callbacks run, so one that
    // reads again from its own callback starts a fresh read.
    //
    // Giving up is told to the neovim connection too, which has no deadline of its own
    // and would hold the request for the next read to trip over.
    let settled = false;
    const abandon = new AbortController();
    const finish = function(method, arg) {
        if (settled) {
            return;
        }
        settled = true;
        clearTimeout(timer);
        abandon.abort();
        nativeSettingsWaiters = null;
        waiters.forEach(function(waiter) {
            waiter[method](arg);
        });
    };
    const timer = setTimeout(function() {
        finish("onException", `the native app did not answer within ${NATIVE_SETTINGS_TIMEOUT / 1000} seconds`);
    }, NATIVE_SETTINGS_TIMEOUT);
    const onReply = (response) => deliverNativeSettings(response,
        (data) => finish("onReady", data),
        (reason) => finish("onException", reason));

    if (nativeHost && nativeHost.request) {
        // No fallback to a one-off process when this connection is unusable: the
        // point of sending it here is that there is ONE neovim.
        nativeHost.request({command: "Settings.read"}, {signal: abandon.signal}).then(onReply, function(error) {
            finish("onException", error && error.message ? error.message : String(error));
        });
        return;
    }

    try {
        chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {command: "Settings.read"}, function(response) {
            if (chrome.runtime.lastError) {
                finish("onException", chrome.runtime.lastError.message);
                return;
            }
            onReply(response);
        });
    } catch (e) {
        finish("onException", e.toString());
    }
}

function dictFromArray(arry, val) {
    var dict = {};
    arry.forEach(function(h) {
        dict[h] = val;
    });
    return dict;
}

function extendObject(target, ss) {
    for (var k in ss) {
        target[k] = ss[k];
    }
}

function getSubSettings(set, keys) {
    var subset;
    if (!keys) {
        // if null/undefined/""
        subset = set;
    } else {
        if ( !(keys instanceof Array) ) {
            keys = [ keys ];
        }
        subset = {};
        keys.forEach(function(k) {
            subset[k] = set[k];
        });
    }
    return subset;
}

function _save(storage, data, cb) {
    if (storage === chrome.storage.sync) {
        // don't store snippets from localPath into sync storage, since sync storage has its quota.
        if (data.localPath) {
            delete data.snippets;
            delete data.localPath;
        }
        if (Object.keys(data).length > 1) {
            storage.set(data, cb);
        }
    } else {
        if (data.localPath) {
            delete data.snippets;
            const cacheSnippets = function(resp) {
                data.snippets = resp;
                storage.set(data, cb);
            };
            // `data` carries no `snippets` key, so the copy already in storage stays:
            // the settings being saved are unrelated to the file.
            const saveWithoutSnippets = function() {
                storage.set(data, cb);
            };
            // try to fetch snippets from localPath and cache it in local storage.
            if (data.localPath === NATIVE_LOCAL_PATH) {
                readNativeSettings(cacheSnippets, saveWithoutSnippets);
            } else {
                request(data.localPath, cacheSnippets, undefined, undefined, saveWithoutSnippets);
            }
        } else {
            storage.set(data, cb);
        }
    }
}

function _registerLlmProviders(llmConf) {
    if (!llmConf) {
        return;
    }
    if (llmConf.ollama && llmConf.ollama.model) {
        llmClients.ollama.model = llmConf.ollama.model;
    }
    if (llmConf.bedrock
        && llmConf.bedrock.accessKeyId
        && llmConf.bedrock.secretAccessKey
        && llmConf.bedrock.model) {
        llmClients.bedrock.init(llmConf.bedrock);
    }
    if (llmConf.custom) {
        const reservedNames = ['bedrock', 'ollama', 'custom'];
        for (const name in llmConf.custom) {
            if (llmConf.custom.hasOwnProperty(name) && llmConf.custom[name].serviceUrl) {
                if (reservedNames.indexOf(name) !== -1) {
                    console.warn(`[Surfingkeys] "${name}" is a built-in LLM provider, skipped as a custom provider.`);
                    continue;
                }
                llmClients.custom.register(name, llmConf.custom[name]);
                llmClients[name] = llmClients.custom;
            }
        }
    }
}

/*
 * Store what the snippets carry, and report whether they carried anything at all --
 * the caller uses that to decide whether this is now the newest word on the
 * providers, see `llmProvidersFromSnippets`.
 */
function _persistLlmProviderConfig(llmConf) {
    const persistable = { custom: llmConf.custom || {} };
    if (llmConf.ollama && llmConf.ollama.model) {
        persistable.ollama = { model: llmConf.ollama.model };
    }
    if (llmConf.bedrock
        && llmConf.bedrock.accessKeyId
        && llmConf.bedrock.secretAccessKey
        && llmConf.bedrock.model) {
        // credentials live in the user's snippets (also stored in chrome.storage),
        // so persist them too; the bedrock client cannot be re-initialised after a
        // background restart without them.
        persistable.bedrock = llmConf.bedrock;
    }
    // an empty or missing llm config means the snippets carried no providers,
    // so leave whatever was stored alone.
    if (llmConf.custom === undefined
        && !(llmConf.ollama && llmConf.ollama.model)
        && !persistable.bedrock) {
        return false;
    }
    chrome.storage.local.set({ _llmProviderConfig: persistable });
    return true;
}

function start(browser) {
    var self = {};

    // Claimed before the first settings load below, so even that read goes over the
    // editor's connection.
    nativeHost = browser.nvimServer || null;

    const isMV3 = chrome.runtime.getManifest().manifest_version === 3;

    var tabHistory = [],
        tabHistoryIndex = 0,
        chromelikeNewTabPosition = 0,
        historyTabAction = false;

    // data by tab id
    var tabActivated = {},
        tabMessages = {},
        tabURLs = {},
        tabIconStatus = {};

    /*
     * Hand a Chrome MV3 user script the scope naming its document's DOM-event
     * channels (see skEventName in runtime.js). The user script runs in that same
     * document but in a JS world of its own, so it cannot see the scope the content
     * script drew there, and page script cannot send an extension message at all --
     * this is the one path the scope travels.
     *
     * Asked of the content script in the sender's own frame rather than served from a
     * table here: this background is a service worker Chrome kills whenever it
     * pleases, and nothing here can re-derive a scope it has forgotten, so a
     * remembered one would leave the user script in an already-loaded frame unable to
     * ever learn the name and its snippets quiet until the page was reloaded.
     */
    self.getChannelScope = function(message, sender, sendResponse) {
        // terminal: asking again cannot conjure a frame the sender never named, and
        // the caller would otherwise spend its whole retry budget on it.
        if (!sender.tab || typeof sender.frameId !== "number") {
            return { error: "no frame to ask", terminal: true };
        }
        // documentId when Chrome gives one: a frame reuses its frameId across
        // navigations, so mid-navigation the frameId can name the document that
        // replaced the sender's, whose scope names channels nobody listens on.
        const target = sender.documentId
            ? { documentId: sender.documentId }
            : { frameId: sender.frameId };
        try {
            chrome.tabs.sendMessage(sender.tab.id, { subject: "getChannelScope" }, target, function(res) {
                if (chrome.runtime.lastError) {
                    // The document did not answer. Its content script registers this
                    // handler at document_start, so a failure here is worth another
                    // ask; the caller decides when to stop.
                    _response(message, sendResponse, { error: chrome.runtime.lastError.message });
                } else if (!res || typeof res.scope !== "string") {
                    _response(message, sendResponse, { error: "the frame did not answer" });
                } else {
                    _response(message, sendResponse, { scope: res.scope });
                }
            });
        } catch (e) {
            return { error: e.message };
        }
    };

    var newTabUrl = browser._setNewTabUrl();

    var conf = {
        llm: { },
        focusAfterClosed: "right",
        tabsMRUOrder: true,
        newTabPosition: 'default',
        showTabIndices: false,
        interceptedErrors: []
    };

    var bookmarkFolders = [];
    function getFolders(tree, root) {
        var cd = root;
        if (tree.title !== "" && (!tree.hasOwnProperty('url') || tree.url === undefined)) {
            cd += "/" + tree.title;
            bookmarkFolders.push({id: tree.id, title: cd + "/"});
        }
        if (tree.hasOwnProperty('children')) {
            for (var i = 0; i < tree.children.length; ++i) {
                getFolders(tree.children[i], cd);
            }
        }
    }

    function createBookmark(page, onCreated) {
        if (page.path.length) {
            chrome.bookmarks.create({
                'parentId': page.folder,
                'title': page.path.shift()
            }, function(newFolder) {
                page.folder = newFolder.id;
                createBookmark(page, onCreated);
            });
        } else {
            chrome.bookmarks.create({
                'parentId': page.folder,
                'title': page.title,
                'url': page.url
            }, function(ret) {
                onCreated(ret);
            });
        }
    }

    function loadSettings(keys, cb) {
        var tmpSet = {
            blocklist: {},
            marks: {},
            findHistory: [],
            cmdHistory: [],
            sessions: {},
            proxyMode: 'clear',
            autoproxy_hosts: [],
            proxy: []
        };

        browser.loadRawSettings(keys, function(set) {
            if (typeof(set.proxy) === "string") {
                set.proxy = [set.proxy];
                set.autoproxy_hosts = [set.autoproxy_hosts];
            }
            if (set.localPath) {
                readSnippets(set.localPath, function(resp) {
                    set.snippets = resp;
                    cb(set);
                }, function (reason) {
                    // The cached snippets stay in `set`, so the last copy read keeps
                    // working while the banner says what went wrong.
                    const from = set.localPath === NATIVE_LOCAL_PATH ? "~/.surfingkeys.js" : set.localPath;
                    set.error = "Failed to read snippets from " + from + (reason ? ": " + reason : "");
                    cb(set);
                });
            } else {
                cb(set);
            }
        }, tmpSet);
    }

    loadSettings(null, function(data) {
        browser._applyProxySettings(data);
    });

    /*
     * The LLM providers, read back from storage at every start.
     *
     * They are configured in the user's snippets, which run in a page, so a
     * registration lives only in the memory of this process -- and an MV3 service
     * worker is evicted as soon as it has been idle for a while. The stored copy that
     * `_persistLlmProviderConfig` leaves behind is what survives that, and this reads
     * it back.
     *
     * Everything that answers about providers waits for this read, because the
     * message that WAKES the worker is delivered before it finishes: a chat sent
     * after an idle period would otherwise be answered from an empty registry --
     * "Please set up bedrock correctly" for credentials the user had configured, a
     * custom provider reported as not implemented, or ollama quietly falling back to
     * its built-in default model.
     *
     * Read straight from storage rather than from inside `loadSettings`: that one may
     * fetch the user's snippets over the network first, and waiting on a request that
     * may never finish is not something a chat can afford.
     */
    let llmProvidersRestored = false;
    let waitingForLlmProviders = [];
    /*
     * Whether a page has since told us what the snippets say -- see `updateSettings`,
     * which every page load reaches. What it registers is by definition newer than
     * what is on disk: a read is answered from the state it was ISSUED in, so a get
     * made at boot carries the value from BEFORE the set that same page load
     * persisted. Restoring on top of that would put the previous model or the
     * previous credentials back, and the request that woke this worker -- dispatched
     * as soon as the read lands -- would be the one to use them.
     */
    let llmProvidersFromSnippets = false;
    /*
     * Releasing the queue is what a waiting request depends on: the frontend books the
     * shared `llmResponse` handler for the duration of one, and a request that never
     * completes silently disables every LLM feature in that frame until a reload. That
     * holds for the failing read too, hence the `catch` below -- a chrome API throws
     * synchronously once the extension context has been invalidated, and a request
     * answered from an empty registry at least says something.
     *
     * There is deliberately no timer behind it. A read that is accepted and then never
     * answered means this worker was suspended, and a timer would have been suspended
     * with it; the storage callback is the only thing that can report on a read.
     */
    function llmProvidersReady() {
        llmProvidersRestored = true;
        const waiting = waitingForLlmProviders;
        waitingForLlmProviders = [];
        waiting.forEach((cb) => cb());
    }
    function whenLlmProvidersReady(cb) {
        if (llmProvidersRestored) {
            cb();
        } else {
            waitingForLlmProviders.push(cb);
        }
    }
    try {
        chrome.storage.local.get({ _llmProviderConfig: {} }, function(stored) {
            // `stored` is undefined when the read failed rather than came back empty
            // (chrome.runtime.lastError is set for the length of this callback); the
            // point is to reach llmProvidersReady() either way, since a throw in here
            // leaves whatever is queued waiting forever
            if (!llmProvidersFromSnippets) {
                _registerLlmProviders(stored && stored._llmProviderConfig);
            }
            llmProvidersReady();
        });
    } catch (e) {
        llmProvidersReady();
    }

    function removeTab(tabId) {
        delete tabActivated[tabId];
        delete tabMessages[tabId];
        delete tabURLs[tabId];
        delete tabIconStatus[tabId];
        tabHistory = tabHistory.filter(function(e) {
            return e !== tabId;
        });
        if (_queueURLs.length) {
            chrome.tabs.create({
                active: false,
                url: _queueURLs.shift()
            });
        }

        _updateTabIndices();
    }
    chrome.tabs.onRemoved.addListener(removeTab);
    function _setScrollPos_bg(tabId) {
        if (tabMessages.hasOwnProperty(tabId)) {
            const message = tabMessages[tabId];
            sendTabMessage(tabId, 0, {
                subject: "setScrollPos",
                scrollLeft: message.scrollLeft,
                scrollTop: message.scrollTop
            });
            delete tabMessages[tabId];
        }
    }

    function sendTabMessage(tabId, frameId, message) {
        const opts = (frameId === -1) ? undefined : {frameId: frameId};
        // use catch to suppress Uncaught (in promise) Error on sending message to unsupported tabs like chrome://
        const p = chrome.tabs.sendMessage(tabId, message, opts);
        if (p) {
            p.catch((e) => {});
        }
    }
    var _lastActiveTabId = null;
    function _tabActivated(tabId) {
        if (_lastActiveTabId !== tabId) {
            if (_lastActiveTabId !== null) {
                sendTabMessage(_lastActiveTabId, 0, {
                    subject: 'tabDeactivated'
                });
            }
            sendTabMessage(tabId, 0, {
                subject: 'tabActivated'
            });
            _lastActiveTabId = tabId;
        }
    }
    chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
        if (changeInfo.status === "complete") {
            if (tab.active) {
                _tabActivated(tabId);
            }
        }
        if (browser.detectTabTitleChange && changeInfo.title) {
            sendTabMessage(tabId, 0, {
                subject: 'titleChanged',
                changeInfo
            });
        }
    });
    chrome.windows.onFocusChanged.addListener(function(w) {
        getActiveTab(function(tab) {
            _tabActivated(tab.id);
        });
    });

    chrome.tabs.onCreated.addListener(function(tab) {
        _updateTabIndices();
    });
    chrome.tabs.onMoved.addListener(function() {
        _updateTabIndices();
    });
    chrome.tabs.onActivated.addListener(function(activeInfo) {
        if (!historyTabAction && activeInfo.tabId != tabHistory[tabHistory.length - 1]) {
            if (tabHistory.length > 10) {
                tabHistory.shift();
            }
            if (tabHistoryIndex != tabHistory.length - 1) {
                tabHistory.splice(tabHistoryIndex + 1, tabHistory.length - 1);
            }
            tabHistory.push(activeInfo.tabId);
            tabHistoryIndex = tabHistory.length - 1;
        }
        tabActivated[activeInfo.tabId] = new Date().getTime();
        _tabActivated(activeInfo.tabId);
        historyTabAction = false;
        chromelikeNewTabPosition = 0;

        _updateTabIndices();
    });
    chrome.tabs.onDetached.addListener(function() {
        _updateTabIndices();
    });
    chrome.tabs.onAttached.addListener(function() {
        _updateTabIndices();
    });

    function getActiveTab(cb) {
        chrome.tabs.query({ active: true, currentWindow: true }, function(tabs) {
            tabs.length > 0 && cb(tabs[0]);
        });
    }
    chrome.commands.onCommand.addListener(function(command) {
        switch (command) {
            case 'restartext':
                chrome.tabs.query({}, function(tabs) {
                    tabs.forEach(function(tab) {
                        chrome.tabs.reload(tab.id);
                    });
                    chrome.runtime.reload();
                });
                break;
            case 'previousTab':
            case 'nextTab':
                getActiveTab(function(tab) {
                    var index = (command === 'previousTab') ? tab.index - 1 : tab.index + 1;
                    chrome.tabs.query({ windowId: tab.windowId }, function(tabs) {
                        index = ((index % tabs.length) + tabs.length) % tabs.length;
                        chrome.tabs.update(tabs[index].id, { active: true });
                    });
                });
                break;
            case 'closeTab':
                getActiveTab(function(tab) {
                    chrome.tabs.remove(tab.id);
                });
                break;
            case 'proxyThis':
                getActiveTab(function(tab) {
                    var host = new URL(tab.url || tab.pendingUrl).host;
                    updateProxy({
                        host: host,
                        operation: "toggle"
                    }, function() {
                        chrome.tabs.reload(tab.id, {
                            bypassCache: true
                        });
                    });
                });
                break;
            default:
                break;
        }
    });

    self.pendingPorts = [];
    function _response(message, sendResponse, result) {
        var idx = self.pendingPorts.indexOf(message);
        if (idx !== -1) {
            self.pendingPorts.splice(idx, 1);
        }
        sendResponse(result);
    }
    function handleMessage(_message, _sender, _sendResponse) {
        if (self.hasOwnProperty(_message.action)) {
            var result = self[_message.action](_message, _sender, _sendResponse);
            if (_message.needResponse) {
                if (result) {
                    _sendResponse(result);
                    _message.needResponse = false;
                } else {
                    self.pendingPorts.push(_message);
                    // An asynchronous response will be sent using sendResponse later.
                }
                return _message.needResponse;
            }
        } else {
            console.log("[unexpected runtime message] " + JSON.stringify(_message));
        }
    }
    chrome.runtime.onMessage.addListener(handleMessage);
    if (isMV3) {
        chrome.runtime.onUserScriptMessage.addListener((m, s, r) => {
            m.fromUserScript = true;
            // Returned, so that an action answering later (getChannelScope asks the
            // sender's frame, request waits on the network) still has an open
            // channel to answer on.
            return handleMessage(m, s, r);
        });
        chrome.runtime.onInstalled.addListener((e) => {
            chrome.userScripts.configureWorld({
                csp: 'script-src \'self\' \'unsafe-eval\'',
                messaging: true
            });
        });
    }

    function _updateSettings(diffSettings, afterSet) {
        diffSettings.savedAt = new Date().getTime();
        _save(chrome.storage.local, diffSettings, function() {
            _save(chrome.storage.sync, diffSettings, function() {
                if (chrome.runtime.lastError) {
                    var error = chrome.runtime.lastError.message;
                }
            });
            if (afterSet) {
                afterSet();
            }
        });
    }

    function _broadcastSettings(data) {
        chrome.tabs.query({}, function(tabs) {
            tabs.forEach(function(tab) {
                sendTabMessage(tab.id, -1, {
                    subject: 'settingsUpdated',
                    settings: data
                });
            });
        });
    }

    function _updateAndPostSettings(diffSettings, afterSet) {
        _broadcastSettings(diffSettings);
        _updateSettings(diffSettings, afterSet);
    }

    function _updateTabIndices() {
        if (conf.showTabIndices) {
            chrome.tabs.query({currentWindow: true}, function(tabs) {
                tabs.forEach(function(tab) {
                    sendTabMessage(tab.id, 0, {
                        subject: "tabIndexChange",
                        index: tab.index + 1
                    });
                });
            });
        }
    }

    function getSenderUrl(sender) {
        // use the tab's url if sender is a frame with blank url.
        return (sender.frameId !== 0 && sender.url === "about:blank") ? sender.tab.url : sender.url;
    }
    function _getState(set, url, blocklistPattern, lurkingPattern) {
        if (set.blocklist['.*']) {
            return "disabled";
        }
        if (url) {
            if (set.blocklist[url.origin]) {
                return "disabled";
            }
            if (blocklistPattern) {
                blocklistPattern = new RegExp(blocklistPattern.source, blocklistPattern.flags);
                if (blocklistPattern.test(url.href)) {
                    return "disabled";
                }
            }
            if (lurkingPattern) {
                lurkingPattern = new RegExp(lurkingPattern.source, lurkingPattern.flags);
                if (lurkingPattern.test(url.href)) {
                    return "lurking";
                }
            }
        }
        return "enabled";
    }
    self.toggleBlocklist = function(message, sender, sendResponse) {
        loadSettings('blocklist', function(data) {
            var origin = ".*";
            var senderOrigin = sender.origin || new URL(getSenderUrl(sender)).origin;
            if (chrome.runtime.getURL("/").toLowerCase().indexOf(senderOrigin.toLowerCase()) !== 0 && senderOrigin !== "null") {
                origin = senderOrigin;
            }
            if (data.blocklist.hasOwnProperty(origin)) {
                delete data.blocklist[origin];
            } else {
                data.blocklist[origin] = 1;
            }
            _updateAndPostSettings({blocklist: data.blocklist}, function() {
                sendResponse({
                    state: _getState(data, sender.tab ? new URL(getSenderUrl(sender)) : null, message.blocklistPattern, message.lurkingPattern),
                    blocklist: data.blocklist,
                    url: origin
                });
            });
        });
    };
    self.toggleMouseQuery = function(message, sender, sendResponse) {
        loadSettings('mouseSelectToQuery', function(data) {
            if (sender.tab && sender.tab.url.indexOf(chrome.runtime.getURL("/")) !== 0) {
                var mouseSelectToQuery = data.mouseSelectToQuery || [];
                var idx = mouseSelectToQuery.indexOf(message.origin);
                if (idx === -1) {
                    mouseSelectToQuery.push(message.origin);
                } else {
                    mouseSelectToQuery.splice(idx, 1);
                }
                _updateAndPostSettings({mouseSelectToQuery: mouseSelectToQuery});
            }
        });
    };
    self.getState = function(message, sender, sendResponse) {
        loadSettings(['blocklist', 'noPdfViewer', 'proxyMode', 'proxy'], function(data) {
            if (sender.tab) {
                _response(message, sendResponse, {
                    // Where chrome.mimeHandler exists Chrome routes PDFs to the
                    // viewer itself, so a PDF a content script sees is one the user
                    // turned the viewer off for: redirecting it would undo ;s.
                    noPdfViewer: chrome.mimeHandler ? true : data.noPdfViewer,
                    proxyMode: data.proxyMode,
                    proxy: data.proxy,
                    state: _getState(data, new URL(getSenderUrl(sender)), message.blocklistPattern, message.lurkingPattern)
                });
            }
        });
    };
    /*
     * Whether PDFs open in pages/pdf_viewer.html. On Chrome 151+ that is Chrome's
     * own per-type handler option, since Chrome does the routing and nothing else
     * can be right about it; below that it is the noPdfViewer setting that
     * content.js redirects by.
     */
    self.getPdfViewer = function(message, sender, sendResponse) {
        if (chrome.mimeHandler) {
            chrome.mimeHandler.getMimeHandlerOptions("application/pdf").then(
                (options) => _response(message, sendResponse, {enabled: options.enabled !== false}),
                (err) => _response(message, sendResponse, {error: err && err.message ? err.message : String(err)})
            );
        } else {
            loadSettings('noPdfViewer', function(data) {
                _response(message, sendResponse, {enabled: !data.noPdfViewer});
            });
        }
    };
    self.setPdfViewer = function(message, sender, sendResponse) {
        const enabled = !!message.enabled;
        if (chrome.mimeHandler) {
            chrome.mimeHandler.setMimeHandlerOptions("application/pdf", {enabled}).then(
                () => _response(message, sendResponse, {enabled}),
                (err) => _response(message, sendResponse, {error: err && err.message ? err.message : String(err)})
            );
        } else {
            _updateAndPostSettings({noPdfViewer: !enabled}, () => {
                _response(message, sendResponse, {enabled});
            });
        }
    };

    self.addVIMark = function(message, sender, sendResponse) {
        loadSettings('marks', function(data) {
            extendObject(data.marks, message.mark);
            _updateAndPostSettings({marks: data.marks});
        });
    };
    self.jumpVIMark = function(message, sender, sendResponse) {
        loadSettings("marks", function(data) {
            var marks = data.marks;
            if (marks.hasOwnProperty(message.mark)) {
                var markInfo = marks[message.mark];
                chrome.tabs.query({}, function(tabs) {
                    tabs = tabs.filter(function(t) {
                        return t.url === markInfo.url;
                    });

                    if (tabs.length === 0) {
                        markInfo.tab = {
                            tabbed: true,
                            active: true
                        };
                        self.openLink(markInfo, sender, sendResponse);
                    } else {
                        if (markInfo.scrollLeft || markInfo.scrollTop) {
                            tabMessages[tabs[0].id] = {
                                scrollLeft: markInfo.scrollLeft,
                                scrollTop: markInfo.scrollTop
                            };
                        }
                        if (tabs[0].id === sender.tab.id) {
                            _setScrollPos_bg(tabs[0].id);
                        } else {
                            chrome.tabs.update(tabs[0].id, {
                                active: true
                            });
                        }
                    }
                });
            }
        });
    };

    function appendNonce(url) {
        if (/https?:\/\//.test(url)) {
            url = url.replace(/\?$/, "");
            let u = new URL(url);
            let con = u.search ? "&" : "?";
            url = `${url}${con}nonce=${new Date().getTime()}`;
        }
        return url;
    }

    // Reads the snippets `localPath` points at, from the native app's file or from a
    // URL. onException always gets a string, because it travels over sendMessage,
    // which turns an Error into an empty object.
    function readSnippets(localPath, onReady, onException) {
        if (localPath === NATIVE_LOCAL_PATH) {
            readNativeSettings(onReady, onException);
        } else {
            request(appendNonce(localPath), onReady, undefined, undefined, function(exp) {
                onException(exp && exp.message ? exp.message : String(exp));
            });
        }
    }

    function _loadSettingsFromUrl(url, cb) {
        readSnippets(url, function(resp) {
            _updateAndPostSettings({localPath: url, snippets: resp});
            registerUserScript(resp, () => {
                cb({status: "Succeeded", snippets: resp});
            });
        }, function (reason) {
            cb({status: "Failed", error: reason});
        });
    };

    self.resetSettings = function(message, sender, sendResponse) {
        chrome.storage.local.clear();
        chrome.storage.sync.clear();
        loadSettings(null, function(data) {
            browser._applyProxySettings(data);
            _response(message, sendResponse, {
                settings: data
            });
            _broadcastSettings(data);
        });
    };
    self.loadSettingsFromUrl = function(message, sender, sendResponse) {
        _loadSettingsFromUrl(message.url, function(status) {
            _response(message, sendResponse, status);
        });
    };
    /*
     * The tabs worth listing, filtered by the caller's query.
     *
     * A tab whose navigation has not committed yet reports no `url` at all -- its
     * destination is in `pendingUrl` -- and it is dropped by default, because a list
     * a person picks a tab from has nothing to show for it.
     *
     * `includeLoading` keeps it, for a caller that is looking for precisely the tab
     * that was opened a moment ago rather than choosing among the ones already there:
     * the LLM chat identifies the tab its `open_url` created by that tab being NEW to
     * the list, so while it cannot be seen the chat cannot put it in its tab group or
     * read it back either, and how long that lasts is decided by how fast the site
     * answers.
     *
     * Such a tab has no title and no `url` for a query to match, so the destination
     * stands in for both -- admitting it and then matching it on nothing would drop
     * every loading tab again the moment a caller passed a filter. The match itself
     * still goes through the shared `filterByTitleOrUrl`, on a projection of the
     * tabs, so the two cannot answer differently.
     */
    function _filterByTitleOrUrl(tabs, query, includeLoading) {
        tabs = tabs.filter(function(b) {
            return b.url || (includeLoading && b.pendingUrl);
        });
        if (!includeLoading) {
            return filterByTitleOrUrl(tabs, query, false);
        }
        const matchable = tabs.map(function(b) {
            return {tab: b, title: b.title, url: b.url || b.pendingUrl};
        });
        return filterByTitleOrUrl(matchable, query, false).map(function(m) {
            return m.tab;
        });
    }
    self.getRecentlyClosed = function(message, sender, sendResponse) {
        chrome.sessions.getRecentlyClosed({}, function(sessions) {
            var tabs = [];
            for (var i = 0; i < sessions.length; i ++) {
                var s = sessions[i];
                if (s.hasOwnProperty('window')) {
                    tabs = tabs.concat(s.window.tabs);
                } else if (s.hasOwnProperty('tab')) {
                    tabs.push(s.tab);
                }
            }
            tabs = _filterByTitleOrUrl(tabs, message.query);
            _response(message, sendResponse, {
                urls: tabs
            });
        });
    };
    self.getTopSites = function(message, sender, sendResponse) {
        if (chrome.topSites) {
            chrome.topSites.get(function(urls) {
                urls = _filterByTitleOrUrl(urls, message.query);
                _response(message, sendResponse, {
                    urls: urls
                });
            });
        } else {
            _response(message, sendResponse, {
                urls: []
            });
        }
    };


    function _getHistory(text, maxResults, cb, sortByMostUsed) {
        browser.getLatestHistoryItem(text, maxResults, (items) => {
            if (sortByMostUsed) {
                items = items.sort(function(a, b) {
                    return b.visitCount - a.visitCount;
                });
            }
            cb(items);
        });
    }
    self.getAllURLs = function(message, sender, sendResponse) {
        chrome.bookmarks.search(message.query || {}, function(bmItems) {
            var urls = bmItems,
                requestCount = message.maxResults || 100;
            var maxResults = requestCount - urls.length;
            if (maxResults > 0) {
                _getHistory(message.query || "", maxResults,  function(historyItems) {
                    urls = urls.concat(historyItems);
                    _response(message, sendResponse, {
                        urls: urls
                    });
                }, true);
            } else {
                _response(message, sendResponse, {
                    urls: urls.slice(0, requestCount)
                });
            }
        });
    };
    self.getTabs = function(message, sender, sendResponse) {
        var tab = sender.tab;
        var queryInfo = message.queryInfo || {};
        chrome.tabs.query(queryInfo, function(tabs) {
            tabs = _filterByTitleOrUrl(tabs, message.filter, message.includeLoading);
            if (tabs.length > message.tabsThreshold && conf.tabsMRUOrder) {
                // only remove current tab when tabsMRUOrder is enabled.
                tabs = tabs.filter(function(b) {
                    return b.id !== tab.id;
                });
                tabs.sort(function(x, y) {
                    // Shift tabs without "last access" data to the end
                    var a = x.lastAccessed || tabActivated[x.id];
                    var b = y.lastAccessed || tabActivated[y.id];

                    if (!isFinite(a) && !isFinite(b)) {
                        return 0;
                    }

                    if (!isFinite(a)) {
                        return 1;
                    }

                    if (!isFinite(b)) {
                        return -1;
                    }

                    return b - a;
                });
            }
            _response(message, sendResponse, {
                tabs: tabs
            });
        });
    };
    /*
     * Group tabs, by default the sender's own. `tabIds` names others instead, for
     * a caller that grouped what it listed rather than where it sits -- the LLM
     * chat's `group_tabs`, which is also why this answers with the group it made:
     * a tool that reports "done" without reading back what happened is a tool the
     * model can claim success for on nothing.
     *
     * `chrome.tabGroups` is absent on some browsers (see getTabGroups below), and
     * a group cannot span windows, so both are reported rather than thrown -- a
     * throw in the background reaches a caller as a timeout it cannot act on.
     */
    self.createTabGroup = function(message, sender, sendResponse) {
        if (!chrome.tabGroups) {
            _response(message, sendResponse, {
                error: "tab groups are not supported by this browser"
            });
            return;
        }
        const tabIds = Array.isArray(message.tabIds) && message.tabIds.length > 0
            ? message.tabIds
            : [sender.tab.id];
        chrome.tabs.group({tabIds: tabIds, groupId: message.groupId}, function(groupId) {
            if (chrome.runtime.lastError || groupId === undefined) {
                _response(message, sendResponse, {
                    error: chrome.runtime.lastError ? chrome.runtime.lastError.message : "no group was created"
                });
                return;
            }
            const done = () => _response(message, sendResponse, {
                groupId: groupId,
                tabIds: tabIds
            });
            if (message.title || message.color) {
                chrome.tabGroups.update(groupId, {
                    title: message.title,
                    color: message.color
                }, done);
            } else {
                done();
            }
        });
    };
    function _getBaseDomain(hostname) {
        if (!hostname) return hostname;
        var parts = hostname.split(".");
        if (parts.length <= 2) return hostname;
        var isNumericTld = /^\d+$/.test(parts[parts.length - 1]);
        if (isNumericTld) return hostname;
        var commonTlds = ["co.uk", "com.au", "com.br", "co.jp", "co.kr", "com.cn", "com.ru", "org.uk", "net.au", "ac.uk"];
        var lastTwo = parts.slice(-2).join(".");
        if (commonTlds.indexOf(lastTwo) !== -1) {
            return parts.slice(-3).join(".");
        }
        return parts.slice(-2).join(".");
    }

    self.sortTabsByDomain = function(message, sender, sendResponse) {
        const windowId = sender.tab.windowId;
        chrome.tabs.query({windowId: windowId}, function(tabs) {
            var pinnedTabs = tabs.filter(function(t) { return t.pinned; });
            var unpinnedTabs = tabs.filter(function(t) { return !t.pinned; });

            var groups = {};
            unpinnedTabs.forEach(function(tab) {
                var domain;
                try {
                    domain = new URL(tab.url).hostname || new URL(tab.url).protocol;
                } catch (e) {
                    domain = "misc";
                }
                if (!groups[domain]) {
                    groups[domain] = [];
                }
                groups[domain].push(tab);
            });

            var sortedDomains = Object.keys(groups).sort();
            var sortedTabs = [];
            sortedDomains.forEach(function(domain) {
                sortedTabs = sortedTabs.concat(groups[domain]);
            });

            chrome.tabs.move(sortedTabs.map(function(t) { return t.id; }), {index: pinnedTabs.length});

            _response(message, sendResponse, {domains: sortedDomains.length});
        });
    };
    self.clusterTabsByDomain = function(message, sender, sendResponse) {
        const windowId = sender.tab.windowId;
        chrome.tabs.query({windowId: windowId}, function(tabs) {
            var pinnedTabs = tabs.filter(function(t) { return t.pinned; });
            var unpinnedTabs = tabs.filter(function(t) { return !t.pinned; });

            var clusters = {};
            unpinnedTabs.forEach(function(tab) {
                var base;
                try {
                    var hostname = new URL(tab.url).hostname;
                    base = hostname ? _getBaseDomain(hostname) : new URL(tab.url).protocol;
                } catch (e) {
                    base = "misc";
                }
                if (!clusters[base]) {
                    clusters[base] = [];
                }
                clusters[base].push(tab);
            });

            var sortedBases = Object.keys(clusters).sort();
            var sortedTabs = [];
            sortedBases.forEach(function(base) {
                sortedTabs = sortedTabs.concat(clusters[base]);
            });

            chrome.tabs.move(sortedTabs.map(function(t) { return t.id; }), {index: pinnedTabs.length});

            _response(message, sendResponse, {clusters: sortedBases.length});
        });
    };
    self.ungroupTab = function(message, sender, sendResponse) {
        chrome.tabs.ungroup([sender.tab.id]);
    };
    self.collapseGroup = function(message, sender, sendResponse) {
        chrome.tabGroups.update(message.groupId, {collapsed: message.collapsed});
    };
    self.getTabGroups = function(message, sender, sendResponse) {
        chrome.tabGroups.query({}, function(groups) {
            let activeGroup = -1;
            // retrieve all tabs of each group
            chrome.tabs.query({}, function(tabs) {
                const tabsInGroup = {};
                tabs.forEach(function(tab) {
                    if (tab.groupId && tab.groupId !== (chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1)) {
                        if (!tabsInGroup[tab.groupId]) {
                            tabsInGroup[tab.groupId] = [];
                        }
                        if (tab.id === sender.tab.id) {
                            activeGroup = tab.groupId;
                        }
                        tabsInGroup[tab.groupId].push({
                            id: tab.id,
                            title: tab.title,
                            url: tab.url,
                            favIconUrl: tab.favIconUrl,
                            active: tab.active,
                            index: tab.index
                        });
                    }
                });

                groups = groups.filter((g) => !g.hermit);
                groups.forEach(function(group) {
                    group.tabs = tabsInGroup[group.id] || [];
                    group.active = group.id === activeGroup;
                });

                _response(message, sendResponse, {
                    groups: groups
                });
            });
        });
    };
    self.togglePinTab = function(message, sender, sendResponse) {
        getActiveTab(function(tab) {
            return chrome.tabs.update(tab.id, {
                pinned: !tab.pinned
            });
        });
    };
    self.closeTabByIds = function(message, sender, sendResponse) {
        chrome.tabs.remove(message.tabIds);
    };
    function focusTab(windowId, tabId) {
        chrome.windows.update(windowId, {
            focused: true
        }, function() {
            chrome.tabs.update(tabId, {
                active: true
            });
        });
    }
    self.focusTab = function(message, sender, sendResponse) {
        if (message.windowId !== undefined && sender.tab.windowId !== message.windowId) {
            focusTab(message.windowId, message.tabId);
        } else {
            chrome.tabs.update(message.tabId, {
                active: true
            });
        }
    };
    self.focusTabByIndex = function(message, sender, sendResponse) {
        var queryInfo = message.queryInfo || {currentWindow: true};
        chrome.tabs.query(queryInfo, function(tabs) {
            if (message.repeats > 0 && message.repeats <= tabs.length) {
                chrome.tabs.update(tabs[message.repeats - 1].id, {
                    active: true
                });
            }
        });
    };
    self.goToLastTab = function(message, sender, sendResponse) {
        if (tabHistory.length > 1) {
            var lastTab = tabHistory[tabHistory.length - 2];
            chrome.tabs.update(lastTab, {
                active: true
            });
        }
    };
    self.historyTab = function(message, sender, sendResponse) {
        if (tabHistory.length > 0) {
            historyTabAction = true;
            if (message.hasOwnProperty("index")) {
                tabHistoryIndex = (parseInt(message.index) + tabHistory.length) % tabHistory.length;
            } else {
                tabHistoryIndex += message.backward ? -1 : 1;
                if (tabHistoryIndex < 0) {
                    tabHistoryIndex = 0;
                } else if (tabHistoryIndex >= tabHistory.length) {
                    tabHistoryIndex = tabHistory.length - 1;
                }
            }
            const tabId = tabHistory[tabHistoryIndex];
            chrome.tabs.update(tabId, {
                active: true
            });
        }
    };
    // limit to between 0 and length
    function _fixTo(to, length) {
        if (to < 0) {
            to = 0;
        } else if (to >= length){
            to = length;
        }
        return to;
    }
    // round base ahead if repeats reaches length
    function _roundBase(base, repeats, length) {
        if (repeats > length - base) {
            base -= repeats - (length - base);
        }
        return base;
    }
    function _nextTab(tab, step) {
        if (tab) {
            chrome.tabs.query({
                windowId: tab.windowId
            }, function(tabs) {
                if (tab.index == 0 && step == -1) {
                    step = tabs.length -1 ;
                } else if (tab.index == tabs.length -1 && step == 1 ) {
                    step = 1 - tabs.length ;
                }
                var to = _fixTo(tab.index + step, tabs.length - 1);
                chrome.tabs.update(tabs[to].id, {
                    active: true
                });
            });
        } else {
            getActiveTab(function(t) {
                _nextTab(t, step);
            });
        }
    }
    self.nextTab = function(message, sender, sendResponse) {
        _nextTab(sender.tab, message.repeats);
    };
    self.previousTab = function(message, sender, sendResponse) {
        _nextTab(sender.tab, -message.repeats);
    };
    function _roundRepeatTabs(tab, repeats, operation) {
        if (tab) {
            chrome.tabs.query({
                windowId: tab.windowId
            }, function(tabs) {
                var tabIds = tabs.map(function(e) {
                    return e.id;
                });
                repeats = _fixTo(repeats, tabs.length);
                var base = _roundBase(tab.index, repeats, tabs.length);
                operation(tabIds.slice(base, base + repeats));
            });
        } else {
            getActiveTab(function(t) {
                _roundRepeatTabs(t, repeats, operation);
            });
        }
    }
    self.reloadTab = function(message, sender, sendResponse) {
        _roundRepeatTabs(sender.tab, message.repeats, function(tabIds) {
            tabIds.forEach(function(tabId) {
                chrome.tabs.reload(tabId, {
                    bypassCache: message.nocache
                });
            });
        });
    };
    self.closeTab = function(message, sender, sendResponse) {
        _roundRepeatTabs(sender.tab, message.repeats, function(tabIds) {
            chrome.tabs.remove(tabIds, function() {
                if ( conf.focusAfterClosed === "left" ) {
                    _nextTab(sender.tab, -1);
                } else if ( conf.focusAfterClosed === "last" ) {
                    self.historyTab({backward: true});
                }
            });
        });
    };

    function _closeTab(s, n) {
        chrome.tabs.query({currentWindow: true}, function(tabs) {
            tabs = tabs.map(function(e) { return e.id; });
            chrome.tabs.remove(tabs.slice(s.tab.index + (n < 0 ? n : 1),
                                          s.tab.index + (n < 0 ? 0 : 1 + n)));
        });
    };

    self.closeTabLeft  = function(message, sender, senderResponse) { _closeTab(sender, -message.repeats);};
    self.closeTabRight = function(message, sender, senderResponse) { _closeTab(sender, message.repeats); };
    self.closeTabsToLeft = function(message, sender, senderResponse) { _closeTab(sender, -sender.tab.index); };
    self.closeTabsToRight = function(message, sender, senderResponse) {
        chrome.tabs.query({currentWindow: true},
                          function(tabs) { _closeTab(sender, tabs.length - sender.tab.index); });
    };
    self.tabOnly = function(message, sender, sendResponse) {
        chrome.tabs.query({currentWindow: true}, function(tabs) {
            tabs = tabs.filter(function(t) {
                return t.id != sender.tab.id && !t.pinned;
            }).map(function(t) { return t.id });
            chrome.tabs.remove(tabs);
        });
    };

    self.closeAudibleTab = function(message, sender, sendResponse) {
        chrome.tabs.query({audible: true}, function(tabs) {
            if (tabs) {
                chrome.tabs.remove(tabs[0].id)
            }
        });
    };
    self.muteTab = function(message, sender, sendResponse) {
        var tab = sender.tab;
        chrome.tabs.update(tab.id, {
            muted: ! tab.mutedInfo.muted
        });
    };
    self.openLast = function(message, sender, sendResponse) {
        if (browser.name === "Safari") {
            chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {command: "reopenLastTab"}, function(response) {
                _response(message, sendResponse, response);
            });
        } else {
            chrome.sessions.restore();
        }
    };
    self.duplicateTab = function(message, sender, sendResponse) {
        chrome.tabs.duplicate(sender.tab.id, function() {
            if (message.active === false) {
                chrome.tabs.update(sender.tab.id, { active: true });
            }
        });
    };
    let previousWindowChoice = -1;
    self.getWindows = function (message, sender, sendResponse) {
        chrome.tabs.query({currentWindow: false}, function(tabs) {
            const windows = {};
            tabs.forEach(t => {
                const tabsInWindow = windows[t.windowId] || [];
                tabsInWindow.push({title: t.title, url: t.url});
                windows[t.windowId] = tabsInWindow;
            });
            _response(message, sendResponse, {
                windows: Object.keys(windows).map(w => {
                    return {
                        id: w,
                        tabs: windows[w],
                        isPreviousChoice: (parseInt(w) === previousWindowChoice)
                    };
                })
            });
        });
    };
    self.moveToWindow = function(message, sender, sendResponse) {
        if (message.windowId === -1) {
            chrome.windows.create({tabId: sender.tab.id});
        } else {
            chrome.tabs.move(sender.tab.id, {windowId: message.windowId, index: -1}, () => {
                focusTab(message.windowId, sender.tab.id);
            });
        }
        previousWindowChoice = message.windowId;
    };
    self.gatherWindows = function(message, sender, sendResponse) {
        const windowId = sender.tab.windowId;
        chrome.tabs.query({currentWindow: false}, function(tabs) {
            tabs.forEach(function(tab) {
                chrome.tabs.move(tab.id, {windowId, index: -1});
            });
        });
    };
    self.gatherTabs = function(message, sender, sendResponse) {
        const windowId = sender.tab.windowId;
        message.tabs.forEach(function(tab) {
            chrome.tabs.move(tab.id, {windowId, index: -1});
        });
    };
    self.getBookmarkFolders = function(message, sender, sendResponse) {
        chrome.bookmarks.getTree(function(tree) {
            bookmarkFolders = [];
            getFolders(tree[0], "");
            _response(message, sendResponse, {
                folders: bookmarkFolders
            });
        });
    };
    self.createBookmark = function(message, sender, sendResponse) {
        removeBookmark(message.page.url, function() {
            createBookmark(message.page, function(ret) {
                _response(message, sendResponse, {
                    bookmark: ret
                });
            });
        });
    };
    function filterBookmarksByQuery(bookmarks, query, caseSensitive) {
        return bookmarks.filter(function(b) {
            var title = b.title, url = b.url;
            if (!caseSensitive) {
                title = title.toLowerCase();
                url = url && url.toLowerCase();
                query = query.toLowerCase();
            }
            return title.indexOf(query) !== -1 || (url && url.indexOf(query) !== -1);
        });
    }
    self.getBookmarks = function(message, sender, sendResponse) {
        if (message.parentId) {
            chrome.bookmarks.getSubTree(message.parentId, function(tree) {
                var bookmarks = tree[0].children;
                if (message.query && message.query.length) {
                    bookmarks = filterBookmarksByQuery(bookmarks, message.query, message.caseSensitive);
                }
                _response(message, sendResponse, {
                    bookmarks: bookmarks
                });
            });
        } else {
            if (message.query && message.query.length) {
                chrome.bookmarks.search(message.query, function(tree) {
                    _response(message, sendResponse, {
                        bookmarks: filterBookmarksByQuery(tree, message.query, message.caseSensitive)
                    });
                });
            } else {
                chrome.bookmarks.getTree(function(tree) {
                    _response(message, sendResponse, {
                        bookmarks: tree[0].children
                    });
                });
            }
        }
    };
    self.getHistory = function(message, sender, sendResponse) {
        _getHistory(message.query || "", message.maxResults || 100, function(tree) {
            _response(message, sendResponse, {
                history: tree
            });
        }, message.sortByMostUsed);
    };
    self.addHistories = function(message, sender, sendResponse) {
        message.history.forEach(h => {
            chrome.history.addUrl({url: h});
        });
    };
    function normalizeURL(url) {
        if (!/^view-source:|^javascript:/.test(url) && /^(?:https?:\/\/)?(?:[^@\/\n]+@)?(?:www\.)?([^:\/\n]+)/im.test(url)) {
            if (/^[\w-]+?:/i.test(url)) {
                url = url;
            } else {
                url = "http://" + url;
            }
        }
        return url;
    }

    function openUrlInNewTab(currentTab, url, message) {
        var newTabPosition;
        if (currentTab) {
            switch (conf.newTabPosition) {
                case 'left':
                    newTabPosition = currentTab.index;
                    break;
                case 'right':
                    newTabPosition = currentTab.index + 1;
                    break;
                case 'first':
                    newTabPosition = 0;
                    break;
                case 'last':
                    break;
                default:
                    newTabPosition = currentTab.index + 1 + chromelikeNewTabPosition;
                    chromelikeNewTabPosition++;
                    break;
            }
        }
        var createProperties = {
            url: url,
            active: message.tab.active,
            index: newTabPosition,
            pinned: message.tab.pinned,
            openerTabId: currentTab.id
        };
        if (message.tab.cookieStoreId) {
            createProperties.cookieStoreId = message.tab.cookieStoreId;
        }
        chrome.tabs.create(createProperties, function(tab) {
            if (message.scrollLeft || message.scrollTop) {
                tabMessages[tab.id] = {
                    scrollLeft: message.scrollLeft,
                    scrollTop: message.scrollTop
                };
            }
        });
    }

    self.openLink = function(message, sender, sendResponse) {
        var url = normalizeURL(message.url);
        if (url.startsWith("javascript:")) {
            sendTabMessage(sender.tab.id, 0, {
                subject: "showBanner",
                message: "JavaScript URLs are not allowed in such operation."
            });
        } else {
            if (message.tab.cookieStoreId) {
                if (browser.name !== "Firefox") {
                    delete message.tab.cookieStoreId;
                } else if (sender.tab && sender.tab.cookieStoreId === message.tab.cookieStoreId) {
                    delete message.tab.cookieStoreId;
                }
            }
            if (message.tab.cookieStoreId) {
                openUrlInNewTab(sender.tab, url, message);
            } else if (message.tab.tabbed) {
                if (sender.frameId !== 0 && chrome.runtime.getURL("pages/frontend.html") === sender.url
                    || !sender.tab) {
                    // if current call was made from Omnibar, the sender.tab may be stale,
                    // as sender was bound when port was created.
                    getActiveTab(function(tab) {
                        openUrlInNewTab(tab, url, message);
                    });
                } else {
                    openUrlInNewTab(sender.tab, url, message);
                }
            } else {
                chrome.tabs.update({
                    url: url,
                    pinned: message.tab.pinned || sender.tab.pinned
                }, function(tab) {
                    if (message.scrollLeft || message.scrollTop) {
                        tabMessages[tab.id] = {
                            scrollLeft: message.scrollLeft,
                            scrollTop: message.scrollTop
                        };
                    }
                });
            }
        }
    };
    /*
     * Open a URL in a new tab SPLIT with the sender's, so the two sit side by side.
     *
     * A split holds exactly two tabs, and what a request from a tab that is ALREADY
     * half of one should do is left to the browser: the create goes through as it
     * stands and whatever comes back -- another split, a refusal -- is what the user
     * gets, rather than a rule enforced here that the browser is free to change.
     *
     * Which means every outcome has to be reported, and as a banner in the page the
     * hint was pressed in: this action answers nothing, because nothing in the page
     * waits on it, so an operation that quietly did nothing would be indistinguishable
     * from a mapping that is not there.
     *
     * No `index` is sent. The two halves of a split are adjacent by definition, so
     * where the new tab lands is the browser's to decide, unlike openLink's
     * newTabPosition.
     */
    self.openSplitView = function(message, sender, sendResponse) {
        // Without a tab there is neither anything to split with nor anywhere to say so.
        if (!sender.tab) {
            return;
        }
        const complain = (text) => sendTabMessage(sender.tab.id, 0, {
            subject: "showBanner",
            message: text
        });
        if (!isSplitViewAvailable()) {
            complain("Split view is not supported by this browser.");
            return;
        }
        const url = normalizeURL(message.url || "");
        if (url.startsWith("javascript:")) {
            complain("JavaScript URLs are not allowed in such operation.");
            return;
        }
        try {
            chrome.tabs.create({
                url: url,
                active: message.active,
                openerTabId: sender.tab.id,
                splitWithTabId: sender.tab.id
            }, function() {
                if (chrome.runtime.lastError) {
                    complain(`Could not open a split view: ${chrome.runtime.lastError.message}`);
                }
            });
        } catch (e) {
            // A createProperties field the browser does not know THROWS rather than
            // being ignored, so a browser with tabs.createSplit but no splitWithTabId
            // arrives here instead of in the callback.
            complain(`Could not open a split view: ${e.message}`);
        }
    };
    /*
     * Put an OPEN tab in a split view beside the sender's: Alt-Enter on a tab result
     * in the omnibar.
     *
     * tabs.createSplit pairs two existing tabs, but only adjacent ones in the same
     * window with the same pinned state and group, neither of them already split. So
     * the tab is brought into that state first: out of its own split, pinned like the
     * sender's, moved next to it and into its group. Whether the SENDER may be split
     * again is the browser's to say, as in openSplitView, and every failure is a
     * banner for the same reason.
     */
    self.splitWithTab = function(message, sender, sendResponse) {
        if (!sender.tab) {
            return;
        }
        const complain = (text) => sendTabMessage(sender.tab.id, 0, {
            subject: "showBanner",
            message: text
        });
        if (typeof message.tabId !== "number") {
            return;
        }
        if (message.tabId === sender.tab.id) {
            complain("This is already the current tab.");
            return;
        }
        if (!isSplitViewAvailable()) {
            complain("Split view is not supported by this browser.");
            return;
        }
        splitWithExistingTab(sender.tab.id, message.tabId, !!message.active).catch((e) => {
            complain(`Could not open a split view: ${e.message}`);
        });
    };
    // A chrome.* call made through its callback, as a promise that rejects on lastError.
    function chromeCall(fn) {
        return new Promise((resolve, reject) => {
            fn((result) => {
                const err = chrome.runtime.lastError;
                err ? reject(new Error(err.message)) : resolve(result);
            });
        });
    }
    async function splitWithExistingTab(baseId, tabId, active) {
        const getTab = (id) => chromeCall((cb) => chrome.tabs.get(id, cb));
        // -1 is both tabs.SPLIT_VIEW_ID_NONE and tabGroups.TAB_GROUP_ID_NONE.
        const none = (id) => id === undefined || id === -1;
        let base = await getTab(baseId);
        let target = await getTab(tabId);
        if (!none(target.splitViewId)) {
            await chromeCall((cb) => chrome.tabs.unsplit(target.splitViewId, cb));
        }
        if (target.pinned !== base.pinned) {
            await chromeCall((cb) => chrome.tabs.update(tabId, {pinned: base.pinned}, cb));
        }
        // Unsplitting and pinning can move tabs, so positions are read afresh.
        base = await getTab(baseId);
        target = await getTab(tabId);
        const sameWindow = target.windowId === base.windowId;
        if (!sameWindow || Math.abs(target.index - base.index) !== 1) {
            // A moved tab ends up AT the index given, so one left of the sender's
            // lands right of it at the sender's own index.
            const leftOfBase = sameWindow && target.index < base.index;
            await chromeCall((cb) => chrome.tabs.move(tabId, {
                windowId: base.windowId,
                index: leftOfBase ? base.index : base.index + 1
            }, cb));
            base = await getTab(baseId);
            target = await getTab(tabId);
        }
        if (target.groupId !== base.groupId) {
            if (none(base.groupId)) {
                await chromeCall((cb) => chrome.tabs.ungroup(tabId, cb));
            } else {
                await chromeCall((cb) => chrome.tabs.group({groupId: base.groupId, tabIds: tabId}, cb));
            }
        }
        await chromeCall((cb) => chrome.tabs.createSplit([baseId, tabId], cb));
        if (active) {
            await chromeCall((cb) => chrome.tabs.update(tabId, {active: true}, cb));
        }
    }
    /*
     * Point ONE named tab at a URL, leaving the focus where it is.
     *
     * `openLink` navigates the tab the caller sits in, or opens a new one; only the
     * background can address a tab it does not live in, so this is the way to
     * navigate a tab by id -- for the LLM chat's `open_url` when it reuses a tab it
     * opened and has already read, instead of leaving one behind per URL.
     *
     * Focus is deliberately untouched: the chat runs in an iframe of the tab the
     * user is on, and activating another tab detaches the frontend mid-answer.
     *
     * The tab is answered back as the browser reports it, because the caller has to
     * be able to say what happened rather than assume it, and every failure -- a
     * closed tab, a URL the browser refuses -- comes back as `error`: a throw here
     * would reach the caller as a timeout it cannot act on. Only http(s) is
     * accepted, so this cannot be turned into a way to run a `javascript:` URL in
     * someone else's tab.
     */
    self.navigateTab = function(message, sender, sendResponse) {
        const tabId = message.tabId;
        const url = normalizeURL(message.url || "");
        if (!Number.isInteger(tabId)) {
            _response(message, sendResponse, {
                error: "no tab id was given"
            });
            return;
        }
        if (!/^https?:\/\//i.test(url)) {
            _response(message, sendResponse, {
                error: `${message.url} is not an http(s) URL`
            });
            return;
        }
        try {
            chrome.tabs.update(tabId, {url: url}, function(tab) {
                if (chrome.runtime.lastError || !tab) {
                    _response(message, sendResponse, {
                        error: chrome.runtime.lastError ? chrome.runtime.lastError.message : "the tab did not answer"
                    });
                } else {
                    _response(message, sendResponse, {
                        tab: tab
                    });
                }
            });
        } catch (e) {
            _response(message, sendResponse, {
                error: e.message
            });
        }
    };
    self.viewSource = function(message, sender, sendResponse) {
        message.url = 'view-source:' + sender.tab.url;
        self.openLink(message, sender, sendResponse);
    };
    function registerUserScript(snippets, callback) {
        if (!isUserScriptsAvailable()) {
            callback && callback();
            return;
        }
        const userScriptId = "settingsSnippets";
        const invokeCallback = () => {
            if (chrome.runtime.lastError) {
                console.error("userScripts API error:", chrome.runtime.lastError);
            }
            callback && callback();
        };
        if (snippets) {
            chrome.userScripts.getScripts({ids:[userScriptId]}, (r) => {
                if (chrome.runtime.lastError) {
                    console.error("userScripts.getScripts error:", chrome.runtime.lastError);
                    callback && callback();
                    return;
                }
                const code = `import('./api.js').then((module) => {module.default("${chrome.runtime.getURL("/")}", (api, settings) => {${snippets}\n})});`;
                const registerSettingSnippets = () => {
                    chrome.userScripts.register([{
                        allFrames: true,
                        id: userScriptId,
                        matches: ['*://*/*', 'file:///*'],
                        js: [{code}],
                        runAt: "document_start"
                    }], invokeCallback);
                };
                if (r.length > 0) {
                    if (r[0].js[0].code !== code) {
                        chrome.userScripts.unregister({ids:[userScriptId]}, registerSettingSnippets);
                    } else {
                        callback && callback();
                    }
                } else {
                    registerSettingSnippets();
                }
            });
        } else {
            chrome.userScripts.getScripts({ids:[userScriptId]}, (r) => {
                if (chrome.runtime.lastError) {
                    console.error("userScripts.getScripts error:", chrome.runtime.lastError);
                    callback && callback();
                    return;
                }
                if (r.length > 0) {
                    chrome.userScripts.unregister({ids:[userScriptId]}, invokeCallback);
                } else {
                    callback && callback();
                }
            });
        }
    }

    function onFullSettingsRequested(data, callback) {
        data.isMV3 = isMV3;
        // `ready`, not `instance`: a pending connection may have no host behind it. A
        // boolean, because a content script receives a promise as a truthy empty
        // object.
        data.useNeovim = !!(browser.nvimServer && browser.nvimServer.ready);
        data.isUserScriptsAvailable = isUserScriptsAvailable();
        // Sent so a page can decide whether the split-view mapping exists at all,
        // which only the background can answer: a content script cannot see
        // chrome.tabs.
        data.isSplitViewAvailable = isSplitViewAvailable();
        if (isMV3) {
            data.showAdvanced = data.isUserScriptsAvailable && data.showAdvanced;
        }

        if (data.isUserScriptsAvailable && data.showAdvanced) {
            registerUserScript(data.snippets, callback);
        } else if (data.isUserScriptsAvailable) {
            registerUserScript(null, callback);
        } else {
            callback && callback();
        }
    }
    self.getSettings = function(message, sender, sendResponse) {
        var pf = loadSettings;
        if (message.key === "RAW") {
            pf = browser.loadRawSettings;
            message.key = "";
        }
        pf(message.key, function(data) {
            if (message.key === undefined) {
                onFullSettingsRequested(data);
            }

            _response(message, sendResponse, {
                settings: data
            });
        });
    };
    function isUserScriptsAvailable() {
        try {
            if (chrome.userScripts) {
                return true;
            }
        } catch {
            return false;
        }
        return false;
    }
    /*
     * Whether this browser can put two tabs side by side.
     *
     * Probed through `tabs.createSplit` even though openSplitView opens its tab with
     * `tabs.create`'s `splitWithTabId`: the same browser feature carries both, and an
     * optional createProperties field cannot be probed at all -- passing one the
     * browser does not know is itself what throws.
     */
    function isSplitViewAvailable() {
        return typeof chrome.tabs.createSplit === "function";
    }
    self.updateSettings = function(message, sender, sendResponse) {
        let error = "";
        if (message.scope === "snippets") {
            // For settings from snippets, don't broadcast the update
            // neither persist into storage
            for (var k in message.settings) {
                if (conf.hasOwnProperty(k)) {
                    conf[k] = message.settings[k];
                }
            }
            const llmConf = conf.llm;
            _registerLlmProviders(llmConf);
            // what a page just told us outranks the stored copy this process booted
            // with, whether or not that read has landed yet -- but only when the
            // snippets actually carried providers: snippets that carry none say
            // nothing about the ones stored earlier, which is why persisting reports
            // back rather than just happening.
            if (_persistLlmProviderConfig(llmConf)) {
                llmProvidersFromSnippets = true;
            }
            if (llmConf.bedrock
                && llmConf.bedrock.accessKeyId
                && llmConf.bedrock.secretAccessKey
                && llmConf.bedrock.model) {
                delete message.settings.llm.bedrock;
            }
            if (llmConf.custom) {
                delete message.settings.llm.custom;
            }
            return { error };
        } else {
            if (message.settings.showAdvanced && isMV3) {
                if (isUserScriptsAvailable()) {
                    chrome.userScripts.configureWorld({
                        csp: 'script-src \'self\' \'unsafe-eval\'',
                        messaging: true
                    });
                    _updateAndPostSettings(message.settings);
                    registerUserScript(message.settings.snippets, () => {
                        _response(message, sendResponse, { error });
                    });
                    return;
                } else {
                    error = "Advanced mode is only available when Developer mode is turned on from chrome://extensions/.";
                }
            } else {
                _updateAndPostSettings(message.settings);
            }
        }
        return { error };
    };
    self.updateInputHistory = function(message, sender, sendResponse) {
        let key = undefined, value;
        for (var k in message) {
            key = k + "History";
            value = message[k];
            break;
        }
        if (key) {
            loadSettings(key, function(data) {
                let curr = data[key] || [];
                let toUpdate = {};
                if (value.constructor.name === "Array") {
                    toUpdate[key] = value;
                    _updateAndPostSettings(toUpdate);
                } else if (value.trim().length && value !== ".") {
                    curr = curr.filter(function(c) {
                        return c.trim().length && c !== value && c !== ".";
                    });
                    curr.unshift(value);
                    if (curr.length > 50) {
                        curr.pop();
                    }
                    toUpdate[key] = curr;
                    _updateAndPostSettings(toUpdate);
                }
                _response(message, sendResponse, {
                    history: curr
                });
            });
        }
    };
    self.setSurfingkeysIcon = function(message, sender, sendResponse) {
        const tabId = sender.tab ? sender.tab.id : undefined;
        // Only touch the icon API when the per-tab state actually changed;
        // every page load reports the state again, most often the same one.
        if (tabId !== undefined && tabIconStatus[tabId] === message.status) {
            return;
        }
        let icon = "icons/48.png";
        if (message.status === "disabled") {
            icon = "icons/48-x.png";
        } else if (message.status === "lurking") {
            icon = "icons/48-l.png";
        }
        const browserAction = isMV3 ? chrome.action : chrome.browserAction;
        browserAction.setIcon({
            path: icon,
            tabId: tabId
        });
        if (tabId !== undefined) {
            tabIconStatus[tabId] = message.status;
        }
    };
    self.request = function(message, sender, sendResponse) {
        request(message.url, function(res) {
            _response(message, sendResponse, {
                text: res
            });
        }, message.headers, message.data, (e) => {
            _response(message, sendResponse, {
                error: e.toString()
            });
        });
    };
    /*
     * The text of ANOTHER tab, for the LLM chat's `read_tab` -- the counterpart of
     * `request` above: that one asks the network for a URL, this one asks the tab
     * the user already has open, so the page arrives as their browser rendered it,
     * after its scripts ran and with their session on it.
     *
     * Only the content script of that tab can read it, and only the background can
     * address a tab it does not live in, so this is the middle of that chain. Frame
     * 0 alone is asked: the answer must be the top document, not whichever iframe
     * replies first.
     *
     * The callback form of sendMessage rather than its promise, since `chrome` in
     * Firefox has no promises (see sendTabMessage), and every failure is answered as
     * an `error` string: a tab with no content script in it -- a browser page, the
     * PDF viewer, an unloaded tab -- rejects here, and the caller has to be able to
     * tell the model that instead of timing out.
     *
     * `self` says the caller asked for its own tab, which its own `read_page` serves
     * better; it is a hint, so a sender without a tab simply does not get it.
     */
    self.getTabMarkdown = function(message, sender, sendResponse) {
        const tabId = message.tabId;
        if (!Number.isInteger(tabId)) {
            _response(message, sendResponse, {
                error: "no tab id was given"
            });
            return;
        }
        const isSelf = !!(sender.tab && sender.tab.id === tabId);
        try {
            chrome.tabs.sendMessage(tabId, {
                subject: "getTabMarkdown"
            }, {frameId: 0}, function(res) {
                if (chrome.runtime.lastError) {
                    _response(message, sendResponse, {
                        error: chrome.runtime.lastError.message
                    });
                } else if (!res) {
                    _response(message, sendResponse, {
                        error: "the tab did not answer"
                    });
                } else {
                    _response(message, sendResponse, {
                        markdown: res.markdown || "",
                        error: res.error,
                        self: isSelf
                    });
                }
            });
        } catch (e) {
            _response(message, sendResponse, {
                error: e.message
            });
        }
    };
    self.requestImage = function(message, sender, sendResponse) {
        fetch(message.url, {
            method: "GET"
        }).then(res => {
            return res.blob()
        }).then(blob => {
            return createImageBitmap(blob)
        }).then(img => {
            const canvas = new OffscreenCanvas(img.width, img.height)
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0,0, canvas.width, canvas.height);
            canvas.convertToBlob().then(blob => {
                const fr = new FileReader();
                fr.onload = function(e) {
                    _response(message, sendResponse, {
                        text: e.target.result
                    });
                }
                fr.readAsDataURL(blob);
            });
        }).catch(exp => {
            _response(message, sendResponse, {
                text: ""
            });
        });
    };
    self.nextFrame = function(message, sender, sendResponse) {
        const tid = sender.tab.id;
        chrome.scripting.executeScript({
            target: {
                allFrames: true,
                tabId: tid,
            },
            func: () => {
                return typeof(getFrameId) === 'function' ? getFrameId() : 0;
            },
        }, function(framesInTab) {
            framesInTab = framesInTab.map((res) => {
                return res.result;
            }).filter((frameId) => {
                return frameId;
            });

            if (framesInTab.length > 0) {
                let i = 0;
                for (i = 0; i < framesInTab.length; i++) {
                    if (framesInTab[i] === message.frameId) {
                        break;
                    }
                }
                i = (i === framesInTab.length - 1) ? 0 : i + 1;
                sendTabMessage(tid, -1, {
                    subject: "focusFrame",
                    frameId: framesInTab[i]
                });
            }
        });
    };
    self.moveTab = function(message, sender, sendResponse) {
        chrome.tabs.query({
            windowId: sender.tab.windowId
        }, function(tabs) {
            var to = _fixTo(sender.tab.index + message.step * message.repeats, tabs.length);
            chrome.tabs.move(sender.tab.id, {
                index: to
            });
        });
    };
    const movingTabGroups = new Set();
    self.moveTabGroup = function({direction, edge}, {tab}) {
        if (!tab || !chrome.tabGroups?.move || (direction !== -1 && direction !== 1) ||
            movingTabGroups.has(tab.windowId)) {
            return;
        }
        const {id, windowId} = tab;
        const ungrouped = chrome.tabGroups.TAB_GROUP_ID_NONE;
        movingTabGroups.add(windowId);
        chromeCall((cb) => chrome.tabs.query({windowId}, cb)).then((tabs) => {
            tabs.sort((a, b) => a.index - b.index);
            const groupId = tabs.find((tab) => tab.id === id)?.groupId;
            if (groupId == null || groupId === ungrouped) {
                return;
            }

            let index;
            if (edge) {
                index = direction === -1 ? tabs.filter((tab) => tab.pinned).length : -1;
            } else {
                const group = tabs.filter((tab) => tab.groupId === groupId);
                const first = group[0].index;
                const last = group[group.length - 1].index;
                const isGrouped = (tab) => tab.groupId != null && tab.groupId !== ungrouped;
                const neighbor = direction === -1
                    ? tabs.slice(0, first).findLast(isGrouped)
                    : tabs.slice(last + 1).find(isGrouped);
                if (!neighbor) {
                    return;
                }
                const inNeighbor = (tab) => tab.groupId === neighbor.groupId;
                // Moving right removes the source tabs before the insertion point.
                index = direction === -1
                    ? tabs.find(inNeighbor).index
                    : tabs.findLast(inNeighbor).index + 1 - group.length;
            }
            return chromeCall((cb) => chrome.tabGroups.move(groupId, {index}, cb));
        }).catch((error) => {
            console.warn("Could not move tab group:", error);
        }).finally(() => {
            movingTabGroups.delete(windowId);
        });
    };
    function _quit() {
        chrome.windows.getAll({
            populate: false
        }, function(windows) {
            windows.forEach(function(w) {
                chrome.windows.remove(w.id);
            });
        });
    }
    self.quit = function(message, sender, sendResponse) {
        _quit();
    };
    self.createSession = function(message, sender, sendResponse) {
        loadSettings('sessions', function(data) {
            chrome.tabs.query({}, function(tabs) {
                var tabGroup = {};
                tabs.forEach(function(tab) {
                    if (tab && tab.index !== void 0) {
                        if (!tabGroup.hasOwnProperty(tab.windowId)) {
                            tabGroup[tab.windowId] = [];
                        }
                        if (tab.url !== newTabUrl) {
                            tabGroup[tab.windowId].push(tab.url);
                        }
                    }
                });
                var tabg = [];
                for (var k in tabGroup) {
                    if (tabGroup[k].length) {
                        tabg.push(tabGroup[k]);
                    }
                }
                data.sessions[message.name] = {};
                data.sessions[message.name]['tabs'] = tabg;
                _updateAndPostSettings({
                    sessions: data.sessions
                }, (message.quitAfterSaved ? _quit : undefined));
            });
        });
    };
    self.openSession = function(message, sender, sendResponse) {
        loadSettings('sessions', function(data) {
            if (data.sessions.hasOwnProperty(message.name)) {
                var urls = data.sessions[message.name]['tabs'];
                urls[0].forEach(function(url) {
                    chrome.tabs.create({
                        url: url,
                        active: false,
                        pinned: false
                    });
                });
                for (var i = 1; i < urls.length; i++) {
                    var a = urls[i];
                    chrome.windows.create({}, function(win) {
                        a.forEach(function(url) {
                            chrome.tabs.create({
                                windowId: win.id,
                                url: url,
                                active: false,
                                pinned: false
                            });
                        });
                    });
                }
                chrome.tabs.query({
                    url: newTabUrl
                }, function(tabs) {
                    chrome.tabs.remove(tabs.map(function(t) {
                        return t.id;
                    }));
                });
            }
        });
    };
    self.deleteSession = function(message, sender, sendResponse) {
        loadSettings('sessions', function(data) {
            delete data.sessions[message.name];
            _updateAndPostSettings({
                sessions: data.sessions
            });
        });
    };
    self.closeDownloadsShelf = function(message, sender, sendResponse) {
        if (message.clearHistory) {
            chrome.downloads.erase({"urlRegex": ".*"});
        } else {
            chrome.downloads.setShelfEnabled(false);
            chrome.downloads.setShelfEnabled(true);
        }
    };
    self.getDownloads = function(message, sender, sendResponse) {
        chrome.downloads.search(message.query, function(items) {
            _response(message, sendResponse, {
                downloads: items
            });
        });
    };
    self.download = function(message, sender, sendResponse) {
        chrome.downloads.download({
            url: message.url,
            filename: message.filename,
            saveAs: message.saveAs
        });
    };
    self.tabURLAccessed = function(message, sender, sendResponse) {
        if (sender.tab) {
            var tabId = sender.tab.id;
            _setScrollPos_bg(tabId);
            if (!tabURLs.hasOwnProperty(tabId)) {
                tabURLs[tabId] = {};
            }
            tabURLs[tabId][message.url] = message.title;
            return {
                active: sender.tab.active,
                index: conf.showTabIndices ? sender.tab.index + 1 : 0
            };
        } else {
            return {};
        }
    };
    self.getTabURLs = function(message, sender, sendResponse) {
        var tabURL = tabURLs[sender.tab.id] || {};
        tabURL = Object.keys(tabURL).map(function(u) {
            return {
                url: u,
                title: tabURL[u]
            };
        });
        return {
            urls: tabURL
        };
    };
    self.getTopURL = function(message, sender, sendResponse) {
        return {
            url: sender.tab ? sender.tab.url : ""
        };
    };

    /*
     * The road between a child frame's content script and the relay in its tab's
     * top frame (uiframe.js), both ways. It runs here rather than by window message
     * because nothing in a window message says who sent it -- a frame's page script
     * can post anything its content script can -- while only an extension's own
     * scripts can reach this. The sender's frame is named from `sender`, never from
     * the message, so a frame cannot speak for another.
     */
    self.relayToUiHost = function(message, sender, sendResponse) {
        if (!sender.tab || typeof sender.frameId !== "number" || sender.frameId === 0) {
            return;
        }
        sendTabMessage(sender.tab.id, 0, {
            subject: "relayToUiHost",
            message: message.message,
            frameId: sender.frameId,
            documentId: sender.documentId
        });
    };
    // only the top frame holds the relay, so only it may answer through here
    self.relayToFrame = function(message, sender, sendResponse) {
        if (!sender.tab || sender.frameId !== 0 || typeof message.frameId !== "number") {
            return;
        }
        const target = message.documentId
            ? { documentId: message.documentId }
            : { frameId: message.frameId };
        const p = chrome.tabs.sendMessage(sender.tab.id, {
            subject: "relayToFrame",
            message: message.message
        }, target);
        if (p) {
            // the frame may be gone, or navigated to a page with no content script
            p.catch(() => {});
        }
    };

    function updateProxy(message, cb) {
        loadSettings(['proxyMode', 'proxy', 'autoproxy_hosts'], function(proxyConf) {
            if (message.operation === "deleteProxyPair") {
                proxyConf.proxy.splice(message.number, 1);
                proxyConf.autoproxy_hosts.splice(message.number, 1);
            } else if (message.operation === "set") {
                proxyConf.proxyMode = message.mode;
                proxyConf.proxy = message.proxy;
                proxyConf.autoproxy_hosts = message.host;
            } else {
                if (message.mode) {
                    proxyConf.proxyMode = message.mode;
                }
                if (!message.number) {
                    message.number = 0;
                }
                if (message.proxy) {
                    proxyConf.proxy[message.number] = message.proxy;
                    if (proxyConf.autoproxy_hosts.length <= message.number) {
                        proxyConf.autoproxy_hosts[message.number] = [];
                    }
                }
                if (message.host) {
                    var hostsDict = dictFromArray(proxyConf.autoproxy_hosts[message.number], 1);
                    var hosts = message.host.split(/\s*[ ,\n]\s*/);
                    if (message.operation === "toggle") {
                        hosts.forEach(function(host) {
                            if (hostsDict.hasOwnProperty(host)) {
                                delete hostsDict[host];
                            } else {
                                hostsDict[host] = 1;
                            }
                        });
                    } else if (message.operation === "add") {
                        hosts.forEach(function(host) {
                            hostsDict[host] = 1;
                        });
                    } else {
                        hosts.forEach(function(host) {
                            delete hostsDict[host];
                        });
                    }
                    proxyConf.autoproxy_hosts[message.number] = Object.keys(hostsDict);
                }
            }
            var diffSet = {
                autoproxy_hosts: proxyConf.autoproxy_hosts,
                proxyMode: proxyConf.proxyMode,
                proxy: proxyConf.proxy
            };
            _updateAndPostSettings(diffSet);
            browser._applyProxySettings(proxyConf);
            cb && cb(diffSet);
        });
    }
    self.updateProxy = function(message, sender, sendResponse) {
        updateProxy(message, function(diffSet) {
            _response(message, sendResponse, diffSet);
        });
    };
    self.setZoom = function(message, sender, sendResponse) {
        var tabId = sender.tab.id;
        var zoomFactor = message.zoomFactor * message.repeats;
        if (zoomFactor == 0) {
            chrome.tabs.getZoomSettings(tabId, function(settings) {
                const defaultZoom = settings.defaultZoomFactor ?
                    settings.defaultZoomFactor : 1;
                chrome.tabs.setZoom(tabId, defaultZoom);
            });
        } else {
            chrome.tabs.getZoom(tabId, function(zf) {
                chrome.tabs.setZoom(tabId, zf + zoomFactor);
            });
        }
    };
    function _removeURL(uid, cb) {
        var type = uid[0], uid = uid.substr(1);
        if (type === 'B') {
            chrome.bookmarks.remove(uid, cb);
        } else if (type === 'H') {
            chrome.history.deleteUrl({url: uid}, cb);
        } else if (type === 'T') {
            uid = uid.split(":").map(function(u) {
                return parseInt(u);
            });
            chrome.windows.update(uid[0], {
                focused: true
            }, function() {
                chrome.tabs.remove(uid[1], cb);
            });
        } else if (type === 'M') {
            loadSettings('marks', function(data) {
                delete data.marks[uid];
                _updateAndPostSettings({marks: data.marks}, cb);
            });
        }
    }
    self.removeURL = function(message, sender, sendResponse) {
        var removed = 0,
            totalToRemoved = message.uid.length,
            uid = message.uid;
        if (typeof(message.uid) === "string") {
            totalToRemoved = 1;
            uid = [ message.uid ];
        }
        function _done() {
            removed ++;
            if (removed === totalToRemoved) {
                _response(message, sendResponse, {
                    response: "Done"
                });
            }
        }
        uid.forEach(function(u) {
            _removeURL(u, _done);
        });

    };
    self.localData = function(message, sender, sendResponse) {
        if (message.data.constructor === Object) {
            chrome.storage.local.set(message.data, function() {
            });
            // broadcast the change also, such as lastKeys
            // we would set lastKeys in sync to avoid breaching chrome.storage.sync.MAX_WRITE_OPERATIONS_PER_MINUTE
            _broadcastSettings(message.data);
        } else {
            // string or array of string keys
            chrome.storage.local.get(message.data, function(data) {
                _response(message, sendResponse, {
                    data: data
                });
            });
        }
    };
    self.captureVisibleTab = function(message, sender, sendResponse) {
        chrome.tabs.captureVisibleTab(null, {format: "png"}, function(dataUrl) {
            _response(message, sendResponse, {
                dataUrl: dataUrl
            });
        });
    };
    self.getCaptureSize = function(message, sender, sendResponse) {
        chrome.tabs.captureVisibleTab(null, {format: "png"}, function(dataUrl) {
            fetch(dataUrl)
                .then(function(res) {
                    return res.blob();
                })
                .then(function(blob) {
                    return createImageBitmap(blob);
                })
                .then(function(img) {
                    _response(message, sendResponse, {
                        width: img.width,
                        height: img.height
                    });
                });
        });
    };
    self.deleteHistoryOlderThan = function(message, sender, sendResponse) {
        var days = message.days || 0, hours = message.hours || 0;
        chrome.history.deleteRange({
            startTime: 0,
            endTime: new Date().getTime() - (days * 86400 + hours * 3600) * 1000
        }, function() {
        });
    };
    function removeBookmark(url, cb) {
        chrome.bookmarks.search({
            url: url
        }, function(bookmarks) {
            bookmarks.forEach(function(b) {
                chrome.bookmarks.remove(b.id);
            });
            cb && cb();
        });
    }
    self.removeBookmark = function(message, sender, sendResponse) {
        removeBookmark(sender.tab.url);
    };
    self.getBookmark = function(message, sender, sendResponse) {
        chrome.bookmarks.search({
            url: sender.tab.url
        }, function(bookmarks) {
            _response(message, sendResponse, {
                bookmarks: bookmarks
            });
        });
    };

    var _queueURLs = [];
    self.queueURLs = function(message, sender, sendResponse) {
        _queueURLs = _queueURLs.concat(message.urls);
    };
    self.getQueueURLs = function(message, sender, sendResponse) {
        return {
            queueURLs: _queueURLs
        };
    };
    self.clearQueueURLs = function(message, sender, sendResponse) {
        _queueURLs = [];
    };

    self.getVoices = function(message, sender, sendResponse) {
        chrome.tts.getVoices(function(voices) {
            _response(message, sendResponse, {
                voices: voices
            });
        });
    };

    self.read = function(message, sender, sendResponse) {
        var options = message.options || {};
        options.onEvent = function(ttsEvent) {
            // https://developer.chrome.com/docs/extensions/mv2/messaging/
            // If multiple pages are listening for onMessage events, only the first to call sendResponse()
            // for a particular event will succeed in sending the response. All other responses to that event will be ignored.
            //
            // Thus for the later events after `start` we will send them in sendTabMessage.
            if (ttsEvent.type === "start") {
                _response(message, sendResponse, {
                    ttsEvent: ttsEvent
                });
            } else {
                sendTabMessage(sender.tab.id, -1, {
                    subject: 'onTtsEvent',
                    ttsEvent: ttsEvent
                });
            }
        };
        chrome.tts.speak(message.content, options);
    };
    self.stopReading = function(message, sender, sendResponse) {
        chrome.tts.stop();
    };

    self.openIncognito = function(message, sender, sendResponse) {
        chrome.windows.create({"url": message.url, "incognito": true});
    };

    var userAgent;
    function onBeforeSendHeaders(details) {
        for (var i = 0; i < details.requestHeaders.length; ++i) {
            if (details.requestHeaders[i].name === 'User-Agent') {
                details.requestHeaders[i].value = userAgent;
                break;
            }
        }
        return {requestHeaders: details.requestHeaders};
    }

    // Safari writes through the native app, which sets the system pasteboard
    // directly, rather than through navigator.clipboard.writeText here: that call
    // runs in the background page, which by the time this message arrives has none
    // of the user activation the original keypress had, and WebKit enforces that
    // requirement strictly enough that the write fails unpredictably. Firefox's
    // background page is not held to that, so it keeps the direct call.
    //
    // Native contract: {command: "Clipboard.write", text}, answered with {} on
    // success or {error} on failure
    self.writeClipboard = function (message, sender, sendResponse) {
        if (browser.name === "Safari") {
            chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {command: "Clipboard.write", text: message.text}, function(response) {
                if (chrome.runtime.lastError) {
                    _response(message, sendResponse, {error: chrome.runtime.lastError.message});
                    return;
                }
                _response(message, sendResponse, response);
            });
        } else {
            navigator.clipboard.writeText(message.text).then(
                () => _response(message, sendResponse, {}),
                (err) => _response(message, sendResponse, {error: err && err.message ? err.message : String(err)})
            );
        }
    };
    self.readClipboard = function (message, sender, sendResponse) {
        // only for Safari
        chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {command: "Clipboard.read"}, function(response) {
            _response(message, sendResponse, response);
        });
    };
    function toUTF8(str) {
        try {
            return decodeURIComponent(escape(str));
        } catch {
            return str;
        }
    }
    /*
     * The reply destination is captured per request, here in this closure, and must
     * stay that way: it cannot be hoisted into one variable that later requests
     * overwrite.
     *
     * Requests overlap. Several frames' content scripts wake this worker at once and
     * queue behind the provider read (see whenLlmProvidersReady), a provider streams
     * for as long as the model takes to answer, and nothing stops the user asking in
     * a second tab meanwhile. Read the destination at delivery time instead of
     * capturing it and it holds whoever asked LAST, so every earlier request's chunks
     * and its completion go to that frame: one tab's answer appears inside another,
     * and the frame that actually asked waits forever on a reply that was delivered
     * elsewhere -- which keeps its `llmResponse` booking and disables every LLM
     * feature there until a reload.
     */
    const llmClientOf = (sender) => ({
        tabId: sender.tab.id,
        frameId: sender.frameId,
        origin: sender.origin.toLowerCase(),
    });
    const sendLLMessage = (client, message) => {
        if (browser.name === "Safari" && chrome.runtime.getURL("/").toLowerCase().indexOf(client.origin) === 0) {
              chrome.runtime.sendMessage(message);
        } else {
            sendTabMessage(client.tabId, client.frameId, message);
        }
    };

    /*
     * The request in flight for each frame, so that `llmAbort` can cancel it.
     *
     * Keyed by frame because a frame only ever has one: every caller books the shared
     * `llmResponse` handler for the duration of a request, and there is nothing in a
     * reply to tell two of them apart anyway. The record still carries the request's
     * OWN name, since a frame's requests come one after another and an abort must not
     * be allowed to land on the wrong one -- see `llmAbort`.
     */
    const llmInFlight = {};
    const llmFrameKey = (client) => `${client.tabId}:${client.frameId}`;

    self.llmRequest = function (message, sender, sendResponse) {
        const client = llmClientOf(sender);
        const frame = llmFrameKey(client);

        /*
         * This request's own record, held in the closure for the same reason the
         * reply destination is: what it says must be about THIS request and not
         * about whichever one is newest by the time it is read.
         *
         * `cancelled` is what makes an abort silent. Cancelling a fetch does not
         * stop it reporting -- the rejection reaches `fail`, which sends a chunk and
         * a completion -- and by then the frame may have asked something new and
         * booked `llmResponse` again, so those two would land in the answer to the
         * NEW question and release its booking early. Nothing about the reply says
         * which request it belongs to, so the abandoned request is silenced here,
         * where that is still known.
         */
        const inFlight = { id: message.requestId, abort: null, cancelled: false };
        llmInFlight[frame] = inFlight;


        const send = (msg) => {
            if (inFlight.cancelled) {
                return;
            }
            sendLLMessage(client, msg);
        };
        // the frame is free again, unless a newer request has since claimed the slot
        const finished = () => {
            if (llmInFlight[frame] === inFlight) {
                delete llmInFlight[frame];
            }
        };

        const provider = message.provider;
        // the request may be what woke this worker, in which case the providers the
        // previous one held have not been read back yet -- see whenLlmProvidersReady
        whenLlmProvidersReady(function() {
            if (inFlight.cancelled) {
                // stopped while queued behind the provider read: there is nothing to
                // abort yet, so not starting it is the abort
                return;
            }
            if (llmClients.hasOwnProperty(provider)) {
                const llmClient = llmClients[provider];
                inFlight.abort = llmClient(message, {
                    onComplete: (message) => {
                        if (message.content && message.content.constructor.name === "Array") {
                            message.content = message.content.map((c) => {
                                return c.type === "text" ? { type: "text", text: toUTF8(c.text) } : c;
                            });
                        }
                        finished();
                        send({
                            subject: 'llmResponse',
                            message,
                            done: true
                        });
                    },
                    onChunk: (chunk) => {
                        send({
                            subject: 'llmResponse',
                            chunk: toUTF8(chunk)
                        });
                    },
                });
                if (inFlight.cancelled && inFlight.abort) {
                    // the abort arrived while the provider was starting up, before
                    // there was anything to call it on
                    inFlight.abort();
                }
            } else {
                /*
                 * The same two messages a provider sends, never one carrying both:
                 * every caller reads `chunk` and `done` as alternatives, so a message
                 * with both is delivered as a chunk and its completion is never seen
                 * -- which leaves the caller's `llmResponse` booking held forever and
                 * silently disables every LLM feature in that frame until a reload.
                 */
                finished();
                send({
                    subject: 'llmResponse',
                    chunk: `**Warning:** There is no LLM provider ${provider} implemented.`
                });
                send({
                    subject: 'llmResponse',
                    message: {},
                    done: true
                });
            }
        });
    };
    /**
     * Cancel the request this frame has in flight, for a user who stopped a chat
     * mid-answer (llmchat.js `stopTurn`).
     *
     * The point is the connection, not the bookkeeping: while it is open the model
     * goes on generating and the user goes on paying for tokens nobody will read.
     * Nothing is sent back, and nothing more from that request reaches the frame --
     * see `cancelled` above -- so the frame is free to ask again immediately.
     *
     * `requestId` says WHICH request is being abandoned, and one that names a request
     * this frame is no longer running does nothing. That silence is the whole reason
     * to check: cancelling makes a request stop reporting, so cancelling the wrong
     * one leaves the frame waiting for an answer that will never come, holding the
     * shared booking, with every LLM feature in it dead until a reload. A caller that
     * sends no name still cancels whatever is in flight, which is all a caller with
     * one request at a time can mean.
     *
     * A frame with nothing in flight is not an error either: an abort races a reply
     * that was already on its way, and the caller cannot know which won.
     */
    self.llmAbort = function (message, sender, sendResponse) {
        const frame = llmFrameKey(llmClientOf(sender));
        const inFlight = llmInFlight[frame];
        if (!inFlight) {
            return;
        }
        if (message.requestId !== undefined && inFlight.id !== message.requestId) {
            return;
        }
        delete llmInFlight[frame];
        inFlight.cancelled = true;
        if (inFlight.abort) {
            inFlight.abort();
        }
    };
    self.getAllLlmProviders = function (message, sender, sendResponse) {
        // the same wait: a woken worker would otherwise report only the built-in
        // providers, leaving the user's own out of the list they pick from
        whenLlmProvidersReady(function() {
            _response(message, sendResponse, {
                providers: Object.keys(llmClients).filter(p => p !== 'custom')
            });
        });
    };

    self.getContainerName = browser._getContainerName(self, _response);
    self.getContainers = browser._getContainers ? browser._getContainers(self, _response) : function(message, sender, sendResponse) {
        _response(message, sendResponse, { containers: [] });
    };
    chrome.runtime.setUninstallURL("http://brookhong.github.io/2018/01/30/why-did-you-uninstall-surfingkeys.html");

    self.connectNative = function (message, sender, sendResponse) {
        if (browser.nvimServer && browser.nvimServer.instance) {
            browser.nvimServer.instance.then(({url, nm}) => {
                nm.postMessage({
                    mode: message.mode
                });
                _response(message, sendResponse, {
                    url,
                });
            }).catch((error) => {
                _response(message, sendResponse, {
                    error,
                });
            });
        }
    };
}

export {
    _save,
    dictFromArray,
    extendObject,
    getSubSettings,
    start
};
