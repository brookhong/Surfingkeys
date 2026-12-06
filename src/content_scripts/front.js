import Mode from './common/mode.js';
import {
    createElementWithContent,
    flashPressedLink,
    generateQuickGuid,
    getAnnotations,
    getBrowserName,
    getDocumentOrigin,
    getElements,
    getExtensionOrigin,
    httpRequest,
    initSKFunctionListener,
    isEditable,
    isInUIFrame,
    scrollIntoViewIfNeeded,
    tabOpenLink,
} from './common/utils.js';
import { RUNTIME, dispatchSKEvent, runtime } from './common/runtime.js';
import toMarkdown from './common/pageMarkdown.js';
import createUiHost from './uiframe.js';

function createFront(insert, normal, hints, visual, browser) {
    var self = {};
    // The agent is a front stub to talk with pages/frontend.html
    // that will live in all content window except the frontend.html
    // as there is no need to make this object live in frontend.html.

    var _uiUserSettings = [];
    function applyUserSettings() {
        for (var cmd of _uiUserSettings) {
            self.command(cmd);
        }
    }

    var frontendPromise;

    function newFrontEnd() {
        frontendPromise = new Promise(function (resolve, reject) {
            createUiHost(browser, (res) => {
                resolve(res);
                applyUserSettings();
            }, receiveFromUiHost);
        });
    }

    // The top frame's relay, created on first use. Not for what does not need one:
    // hiding a keystroke nobody was shown, or anything before document.body exists,
    // which the frontend iframe cannot be attached without (#2132).
    function withUiHost(message, cb) {
        if (!frontendPromise) {
            if (message.action === "hideKeystroke" || document.body === null) {
                return;
            }
            newFrontEnd();
        }
        frontendPromise.then(cb);
    }

    var _callbacks = {};
    self.command = function(args, successById) {
        args.toFrontend = true;
        args.origin = getDocumentOrigin();
        args.id = generateQuickGuid();
        if (successById) {
            args.ack = true;
            _callbacks[args.id] = successById;
        }
        sendToUiHost(args);
    };

    /*
     * To the relay in the top frame (uiframe.js), which accepts nothing by window
     * message from a content script: page script in the same window could post the
     * very same message, and run any omnibar command with it -- setProxy included.
     * The top frame calls it directly; a child frame goes through the background,
     * which page script cannot reach.
     */
    function sendToUiHost(message) {
        if (window === top) {
            withUiHost(message, (uiHost) => uiHost.receiveFromTop(message));
        } else {
            RUNTIME('relayToUiHost', { message });
        }
    }
    if (window === top) {
        runtime.on('relayToUiHost', function(msg) {
            withUiHost(msg.message, (uiHost) => uiHost.receiveFromFrame(msg.message, msg.frameId, msg.documentId));
        });
    } else {
        runtime.on('relayToFrame', function(msg) {
            receiveFromUiHost(msg.message);
        });
    }

    function applyUICommand(cmd) {
        _uiUserSettings.push(cmd);
        if (frontendPromise) {
            frontendPromise.then(function() {
                self.command(cmd);
            });
        }
    }

    /*
     * Copy runtime.conf keys from this frame into the frontend's.
     *
     * The frontend gets the user's snippet settings but never loads the full
     * settings, so a value the background puts there (useNeovim, set when the
     * Neovim host is connected) exists only on this side. Copy it from here
     * rather than asking the background again, so the frontend always picks the
     * editor this page picks.
     */
    self.syncConfToUI = function(keys) {
        const conf = {};
        for (const k of keys) {
            conf[k] = runtime.conf[k];
        }
        applyUICommand({
            action: 'applyUserSettings',
            userSettings: conf
        });
    };

    var _listSuggestions = {};
    self.addSearchAlias = function (alias, prompt, url, suggestionURL, listSuggestion, options) {
        if (suggestionURL && listSuggestion) {
            _listSuggestions[suggestionURL] = listSuggestion;
        }
        applyUICommand({
            action: 'addSearchAlias',
            alias: alias,
            prompt: prompt,
            url: url,
            suggestionURL: suggestionURL,
            options: options,
        });
    };
    self.removeSearchAlias = function (alias) {
        applyUICommand({
            action: 'removeSearchAlias',
            alias: alias
        });
    };
    self.setHintsCharacters = function (chars) {
        applyUICommand({
            action: 'setHintsCharacters',
            characters: chars
        });
    };

    var _actions = {};
    var skCallbacks = {};

    self.performInlineQueryOnSelection = function(word) {
        var b = document.getSelection().getRangeAt(0).getClientRects()[0];
        self.performInlineQuery(word, b, function(pos, queryResult) {
            if (queryResult) {
                dispatchSKEvent("front", ['showBubble', {
                    top: pos.top,
                    left: pos.left,
                    height: pos.height,
                    width: pos.width
                }, queryResult, false]);
            }
        });
    };
    function querySelectedWord() {
        var selection = document.getSelection();
        var word = selection.toString().trim();
        if (word && !/[\W_]/.test(word) && word.length && selection.type === "Range") {
            self.performInlineQueryOnSelection(word);
        }
    }

    _actions["updateInlineQuery"] = function (message) {
        if (message.word) {
            self.performInlineQueryOnSelection(message.word);
        } else {
            querySelectedWord();
        }
    };

    _actions["getSearchSuggestions"] = function (message) {
        var ret = null;
        if (_listSuggestions.hasOwnProperty(message.url)) {
            const listSuggestion = _listSuggestions[message.url];
            if (typeof listSuggestion === "function") {
                ret = listSuggestion(message.response, {
                    url: message.requestUrl,
                    query: message.query,
                });
            } else {
                ret = new Promise((resolve, reject) => {
                    const callbackId = generateQuickGuid();
                    skCallbacks[callbackId] = (res) => {
                        resolve(res);
                    };

                    dispatchSKEvent('user', ["getSearchSuggestions", message.url, message.response, {
                        url: message.requestUrl,
                        query: message.query,
                    }, callbackId]);
                });
            }
        }
        return ret;
    };

    self.executeCommand = function (cmd) {
        self.command({
            action: 'executeCommand',
            cmdline: cmd
        });
    };

    var frameElement = createElementWithContent('div', 'Hi, I\'m here now!', {id: "sk_frame"});
    frameElement.fromSurfingKeys = true;
    function highlightElement(sn) {
        document.documentElement.append(frameElement);
        var rect = sn.rect;
        frameElement.style.top = rect.top + "px";
        frameElement.style.left = rect.left + "px";
        frameElement.style.width = rect.width + "px";
        frameElement.style.height = rect.height + "px";
        frameElement.style.display = "";
        setTimeout(function() {
            frameElement.remove();
        }, sn.duration);
    }

    function getAllAnnotations() {
        let mappings = [ normal.mappings,
            visual.mappings,
            insert.mappings
        ];
        const lurk = normal.getLurkMode();
        if (lurk) {
            mappings.unshift(lurk.mappings);
        }
        return mappings.map(getAnnotations).reduce(function(a, b) {
            return a.concat(b);
        });
    }

    self.showUsage = function() {
        self.command({
            action: 'showUsage',
            metas: getAllAnnotations()
        });
    };

    self.getUsage = function(cb) {
        self.command({
            action: 'getUsage',
            metas: getAllAnnotations()
        }, function(response) {
            cb(response.data);
        });
    };

    function hidePopup() {
        self.command({
            action: 'hidePopup'
        });
    }

    function updateElementBehindEditor(data) {
        // setEditorText and setValueWithEventDispatched are experimental APIs from Brook Build of Chromium
        // https://brookhong.github.io/2021/04/18/brook-build-of-chromium.html
        if (elementBehindEditor.nodeName === "DIV") {
            if (elementBehindEditor.className === "CodeMirror-code") {
                window.getSelection().selectAllChildren(elementBehindEditor)
                let dataTransfer = new DataTransfer()
                dataTransfer.items.add(data, 'text/plain')
                elementBehindEditor.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dataTransfer}))
            } else {
                data = data.replace(/\n+$/, '');

                if (typeof elementBehindEditor.setEditorText === "function") {
                    elementBehindEditor.setEditorText(data);
                } else {
                    elementBehindEditor.innerText = data;
                }
            }
        } else {
            if (typeof elementBehindEditor.setValueWithEventDispatched === "function") {
                elementBehindEditor.setValueWithEventDispatched(data);
            } else {
                elementBehindEditor.value = data;
                var evt = document.createEvent("HTMLEvents");
                evt.initEvent("change", false, true);
                elementBehindEditor.dispatchEvent(evt);
            }
        }
    }

    var onEditorSaved, elementBehindEditor;

    /**
     * Launch the vim editor.
     *
     * @param {HTMLElement} element the target element which the vim editor is launched for, this parameter can also be a string, which will be used as default content in vim editor.
     * @param {function} onWrite a callback function to be executed on written back from vim editor.
     * @param {string} [type=null] the type for the vim editor, which can be `url`, if not provided, it will be tag name of the target element.
     * @param {boolean} [useNeovim=false] the vim editor will be the embeded JS implementation, if `useNeovim` is true, neovim will be used through natvie messaging.
     * @name Front.showEditor
     *
     * @example
     * mapkey(';U', '#4Edit current URL with vim editor, and reload', function() {
     *     Front.showEditor(window.location.href, function(data) {
     *         window.location.href = data;
     *     }, 'url');
     * });
     */
    self.showEditor = function(element, onWrite, type, useNeovim) {
        var content,
            type = type || element.localName,
            initial_line = 0;
        if (typeof(element) === "string") {
            content = element;
            elementBehindEditor = document.body;
        } else if (type === 'select') {
            var selected = element.value;
            content = Array.from(element.querySelectorAll('option')).map(function(n, i) {
                if (n.value === selected) {
                    initial_line = i;
                }
                return n.innerText.trim() + " >< " + n.value;
            }).join('\n');
            elementBehindEditor = element;
        } else {
            elementBehindEditor = element;
            if (elementBehindEditor.nodeName === "DIV") {
                if (elementBehindEditor.className === "CodeMirror-code") {
                    let codeMirrorLines = elementBehindEditor.querySelectorAll(".CodeMirror-line")
                    content = Array.from(codeMirrorLines).map(el => el.innerText).join("\n")
                    // Remove the red dot (char code 8226) that CodeMirror uses to visualize the zero-width space.
                    content = content.replace(/\u200B/g, "")

                } else {
                    content = elementBehindEditor.innerText;
                }
            } else {
                content = elementBehindEditor.value;
            }
        }
        onEditorSaved = onWrite || updateElementBehindEditor;
        const cmd = {
            action: 'showEditor',
            type: type || "textarea",
            initial_line: initial_line,
            content: content
        };
        if (useNeovim || runtime.conf.useNeovim) {
            cmd.file_name = `${new URL(window.location.origin).host}/${elementBehindEditor.nodeName.toLowerCase()}`;
        }
        self.command(cmd);
    };

    self.chooseTab = function() {
        if (normal.repeats !== "") {
            RUNTIME('focusTabByIndex');
        } else {
            self.command({
                action: 'chooseTab'
            });
        }
    };

    self.groupTab = function() {
        self.command({
            action: 'groupTab'
        });
    };

    self.openContainer = function() {
        self.command({
            action: 'openContainer'
        });
    };

    /**
     * Open the omnibar.
     *
     * @param {object} args `type` the sub type for the omnibar, which can be `Bookmarks`, `AddBookmark`, `History`, `URLs`, `RecentlyClosed`, `TabURLs`, `Tabs`, `Windows`, `VIMarks`, `SearchEngine`, `Commands`, `OmniQuery` and `UserURLs`.
     * @name Front.openOmnibar
     *
     * @example
     * mapkey('ou', '#8Open AWS services', function() {
     *     var services = Array.from(top.document.querySelectorAll('#awsc-services-container li[data-service-href]')).map(function(li) {
     *         return {
     *             title: li.querySelector("span.service-label").textContent,
     *             url: li.getAttribute('data-service-href')
     *         };
     *     });
     *     if (services.length === 0) {
     *         services = Array.from(top.document.querySelectorAll('div[data-testid="awsc-nav-service-list"] li[data-testid]>a')).map(function(a) {
     *             return {
     *                 title: a.innerText,
     *                 url: a.href
     *             };
     *         });
     *     }
     *     Front.openOmnibar({type: "UserURLs", extra: services});
     * }, {domain: /console.amazonaws|console.aws.amazon.com/i});
     */
    var _userURLsHasCustomOnEnter = false;
    self.openOmnibar = function(args) {
        args.action = 'openOmnibar';
        _userURLsHasCustomOnEnter = false;
        if (args.type === "LLMChat") {
            args.extra = args.extra || {};
            args.extra.url = window.location.href.replace(/\#[^\#]*$/, '');
        }
        if (args._hasCustomOnEnter) {
            _userURLsHasCustomOnEnter = true;
            delete args._hasCustomOnEnter;
        }
        self.command(args);
    };

    _actions['userURLs_entered'] = function(message) {
        if (_userURLsHasCustomOnEnter) {
            _userURLsHasCustomOnEnter = false;
            dispatchSKEvent('user', ['userURLs_onEnter', message.item, message.ctrlKey, message.shiftKey]);
        } else if (message.splitView) {
            RUNTIME('openSplitView', { url: message.item.url, active: !message.ctrlKey });
        } else {
            RUNTIME('openLink', {
                tab: { tabbed: message.tabbed, active: !message.ctrlKey },
                url: message.item.url
            });
        }
    };

    _actions['containerSelected'] = function(message) {
        hints.setContainerCookieStoreId(message.cookieStoreId);
        hints.create("", hints.dispatchMouseClick);
    };

    var _inlineQuery = false;
    var _showQueryResult;
    self.performInlineQuery = function (query, pos, showQueryResult) {
        if (document.dictEnabled !== undefined) {
            if (window.location.href.startsWith("chrome://dictorium-query/")) {
                if (window === top) {
                    window.location.href = `chrome://dictorium-query/${query}`;
                } else {
                    window.postMessage({dictorium_data: { type: 'DictoriumReload', word: query }});
                }
            } else {
                window.postMessage({dictorium_data: {
                    type: "OpenDictoriumQuery",
                    word: query,
                    sentence: "",
                    pos: pos,
                    source: window.location.href
                }});
            }
            hidePopup();
        } else if (_inlineQuery) {
            if (runtime.conf.autoSpeakOnInlineQuery) {
                browser.readText(query);
            }
            query = query.toLocaleLowerCase();
            RUNTIME('updateInputHistory', { OmniQuery: query });

            const callbackId = generateQuickGuid();
            skCallbacks[callbackId] = (res) => {
                showQueryResult(pos, res);
            };
            dispatchSKEvent('user', ["performInlineQuery", query, callbackId]);
        } else if (isInUIFrame()) {
            _showQueryResult = function(result) {
                showQueryResult(pos, result);
            };
            document.getElementById("proxyFrame").contentWindow.postMessage({surfingkeys_content_data: {
                action: "performInlineQuery",
                pos: pos,
                query: query
            }}, "*");
        } else {
            tabOpenLink("https://github.com/brookhong/Surfingkeys/wiki/Register-inline-query");
            hidePopup();
        }
    };

    /**
     * Register an inline query.
     *
     * @param {object} args `url`: string or function, the dictionary service url or a function to return the dictionary service url, `parseResult`: function, a function to parse result from dictionary service and return a HTML string to render explanation, `headers`: object[optional], in case your dictionary service needs authentication.
     * @name Front.registerInlineQuery
     *
     * @see [example](https://github.com/brookhong/Surfingkeys/wiki/Register-inline-query).
     */
    self.registerInlineQuery = function() {
        _inlineQuery = true;
    };
    self.openOmniquery = function(args) {
        self.openOmnibar(({type: "OmniQuery", extra: args.query, style: args.style}));
    };

    var _keyHints = {
        accumulated: "",
        candidates: {},
        key: ""
    };

    self.showStatus = function (msgs, duration) {
        // when showModeStatus is on, showStatus will cause uiHost injected too early
        // which could break some host scripts from sites in Firefox.
        const waitForHostScripts = (getBrowserName() === "Firefox") ? 1000 : 0;
        setTimeout(() => {
            self.command({
                action: "showStatus",
                contents: msgs,
                duration: duration
            });
        }, waitForHostScripts);
    };
    self.toggleStatus = function (visible) {
        self.command({
            action: "toggleStatus",
            visible: visible
        });
    };

    let onDialogResponseOk = null;
    _actions["dialogResponse"] = function (message) {
        if (message.result === "Ok" && onDialogResponseOk) {
            onDialogResponseOk();
        } else {
            onDialogResponseOk = null;
        }
    };

    skCallbacks = initSKFunctionListener("front", {
        showPopup: (content) => {
            self.command({
                action: 'showPopup',
                content
            });
        },
        showDialog: (question, onOk) => {
            self.command({
                action: 'showDialog',
                question
            });
            onDialogResponseOk = onOk;
        },
        applySettingsFromSnippets: (us) => {
            applyUICommand({
                action: 'applyUserSettings',
                userSettings: us
            });
            const cloneUS = JSON.parse(JSON.stringify(us));
            // overrides local settings from snippets
            for (var k in cloneUS) {
                if (runtime.conf.hasOwnProperty(k)) {
                    runtime.conf[k] = cloneUS[k];
                    delete cloneUS[k];
                }
           }
            if (runtime.conf.enableEmojiInsertion) {
                insert.enableEmojiInsertion();
            }
            if (Object.keys(cloneUS).length > 0 && window === top) {
                // left settings are for background, need not broadcast the update, neither persist into storage
                RUNTIME('updateSettings', {
                    scope: "snippets",
                    settings: cloneUS
                });
            }
            dispatchSKEvent('settingsFromSnippetsLoaded');
        },
        querySelectedWord,
        addMapkey: (mode, new_keystroke, old_keystroke) => {
            applyUICommand({
                action: 'addMapkey',
                mode: mode,
                new_keystroke: new_keystroke,
                old_keystroke: old_keystroke
            });
        },
        addVimMap: (lhs, rhs, ctx) => {
            applyUICommand({
                action: 'addVimMap',
                lhs: lhs,
                rhs: rhs,
                ctx: ctx
            });
        },
        addVimKeyMap: (vimKeyMap) => {
            applyUICommand({
                action: 'addVimKeyMap',
                vimKeyMap
            });
        },
        addCommand: (name, description) => {
            applyUICommand({
                action: 'addCommand',
                name: name,
                description: description
            });
        },
        highlightElement,
        hidePopup,
        openFinder: () => {
            self.command({
                action: "openFinder"
            });
        },
        showBanner: (msg, linger_time) => {
            self.command({
                action: "showBanner",
                content: msg,
                linger_time: linger_time
            });
        },
        showBubble: (pos, msg, noPointerEvents) => {
            if (msg.length > 0) {
                pos.winWidth = window.innerWidth;
                pos.winHeight = window.innerHeight;
                pos.winX = 0;
                pos.winY = 0;
                if (window.frameElement) {
                    pos.winX = window.frameElement.offsetLeft;
                    pos.winY = window.frameElement.offsetTop;
                }
                self.command({
                    action: "showBubble",
                    content: msg,
                    position: pos,
                    noPointerEvents: noPointerEvents
                });
            }
        },
        hideBubble: () => {
            self.command({
                action: 'hideBubble'
            });
        },
        hideKeystroke: () => {
            _keyHints.accumulated = "";
            _keyHints.candidates = {};
            self.command({
                action: 'hideKeystroke'
            });
        },
        showKeystroke: (key, mode) => {
            _keyHints.accumulated += key;
            _keyHints.key = key;
            _keyHints.candidates = {};

            var root = mode.mappings.find(_keyHints.accumulated);
            if (root) {
                root.getMetas(function(m) {
                    return true;
                }).forEach(function(m) {
                    _keyHints.candidates[m.word] = {
                        annotation: m.annotation
                    };
                });
            }

            self.command({
                action: 'showKeystroke',
                keyHints: _keyHints
            });
        },
        openOmnibar: self.openOmnibar,
        showStatus: self.showStatus,
        toggleStatus: self.toggleStatus,
    });

    _actions["ace_editor_saved"] = function(response) {
        if (response.data !== undefined) {
            onEditorSaved(response.data);
        }
        if (runtime.conf.focusOnSaved && isEditable(elementBehindEditor)) {
            normal.passFocus(true);
            elementBehindEditor.focus();
            insert.enter(elementBehindEditor);
        }
    };
    _actions["nextEdit"] = function(response) {
        var sel = hints.getSelector() || "input, textarea, *[contenteditable=true], select";
        sel = getElements(sel);
        if (sel.length) {
            var i = sel.indexOf(elementBehindEditor);
            i = (i + (response.backward ? -1 : 1)) % sel.length;
            sel = sel[i];
            scrollIntoViewIfNeeded(sel);
            flashPressedLink(sel, () => {
                self.showEditor(sel);
            });
        }
    };

    _actions["omnibar_query_entered"] = function(response) {
        RUNTIME('updateInputHistory', { OmniQuery: response.query });
        self.performInlineQuery(response.query, {
            top: 0,
            left: 80,
            height: 0,
            width: 100
        },function(pos, queryResult) {
            if (queryResult.constructor.name !== "Array") {
                queryResult = [queryResult];
            }
            if (getBrowserName() === "Chrome") {
                var sentence = visual.findSentenceOf(response.query);
                if (sentence.length > 0) {
                    queryResult.push(sentence);
                }
            }

            self.command({
                action: 'updateOmnibarResult',
                words: queryResult
            });
        });
    };

    _actions["getBackFocus"] = function(response) {
        window.focus();
        if (window === top && frontendPromise) {
            frontendPromise.then((uiHost) => {
                if (uiHost.shadowRoot.contains(document.activeElement)) {
                    // fix for Firefox, blur from iframe for frontend after Omnibar closed.
                    document.activeElement.blur();
                }
            });
        }
    };

    /*
     * The words on the page, for the completers that count them -- the omnibar's
     * and the editor's. They split on non-word characters and rank what is left, so
     * this stays plain text: Markdown would feed them URL fragments and punctuation
     * as if those were words the user might want to type.
     */
    _actions["getPageText"] = function(response) {
        return document.body.innerText;
    };

    /*
     * The page as Markdown, for the LLM chat's `read_page` -- see pageMarkdown.js
     * for why a model is handed that rather than text.
     */
    _actions["getPageMarkdown"] = function(response) {
        return toMarkdown(document.body);
    };

    /*
     * The same Markdown, for a chat that is NOT in this tab: the LLM chat's
     * `read_tab`.
     *
     * A second door is needed because the first one is this tab's frontend asking
     * its own content script over postMessage, and a chat in another tab cannot
     * reach that far. This one arrives from the background, the only place that can
     * address a tab it does not live in, and it is sent to frame 0 alone -- so the
     * top document answers and no iframe answers over it.
     *
     * The reply is synchronous by necessity: runtime.js never returns true from its
     * message listener, so the channel is closed the moment this returns and a
     * handler that answered later would answer nobody. A conversion that throws is
     * reported rather than left silent, since silence reaches the model as a
     * timeout it cannot act on.
     */
    runtime.on('getTabMarkdown', function(msg, sender, response) {
        try {
            response({markdown: document.body ? toMarkdown(document.body) : ""});
        } catch (e) {
            response({error: e.message});
        }
    });

    /*
     * Point the user at a passage on the page, for the LLM chat's
     * `highlight_on_page`: the answer says what the page says, this says where it
     * says it. The marks are the ones `/` leaves behind, so `n` walks them and Esc
     * clears them, and nothing here enters visual mode -- the omnibar still has the
     * focus while the chat is open.
     *
     * Answers with a count rather than a boolean: a query that matched nothing is
     * something the model has to be told, since it will otherwise report that it
     * highlighted a phrase the page does not contain.
     */
    _actions["highlightOnPage"] = function(message) {
        return { count: visual.highlightMatches(message.query) };
    };

    var _pendingQuery;
    function clearPendingQuery() {
        if (_pendingQuery) {
            clearTimeout(_pendingQuery);
            _pendingQuery = undefined;
        }
    }

    _actions["visualUpdate"] = function(message) {
        clearPendingQuery();
        _pendingQuery = setTimeout(function() {
            visual.visualUpdate(message.query);
            self.command({
                action: "visualUpdated"
            });
        }, 500);
    };

    _actions["visualClear"] = function(message) {
        clearPendingQuery();
        visual.visualClear();
    };

    _actions["visualEnter"] = function(message) {
        clearPendingQuery();
        visual.visualEnter(message.query);
    };

    _actions["emptySelection"] = function(message) {
        visual.emptySelection();
    };

    _actions["executeUserCommand"] = function(message) {
        dispatchSKEvent('user', ['executeUserCommand', message.name, message.args]);
    };

    var _active = window === top;
    _actions['deactivated'] = function(message) {
        _active = false;
    };

    _actions['activated'] = function(message) {
        _active = true;
    };

    runtime.on('focusFrame', function(msg, sender, response) {
        if (msg.frameId === window.frameId) {
            window.focus();
            document.body.scrollIntoView({
                behavior: 'auto',
                block: 'center',
                inline: 'center'
            });
            highlightElement({
                duration: 500,
                rect: {
                    top: 0,
                    left: 0,
                    width: window.innerWidth,
                    height: window.innerHeight
                }
            });
        }
    });

    /*
     * What the relay in the top frame (uiframe.js) hands this frame: called directly
     * in the top frame, and through the background in a child frame -- never from a
     * window message, which page script could forge as easily as read.
     */
    function receiveFromUiHost(_message) {
        if (!_message) {
            return;
        }
        if (_message.action === "frontendDestroyed") {
            frontendPromise = undefined;
        } else if (_active) {
            if (_callbacks[_message.id]) {
                var f = _callbacks[_message.id];
                // returns true to make callback stay for coming response.
                if (!f(_message)) {
                    delete _callbacks[_message.id];
                }
            } else if (_message.action && _actions.hasOwnProperty(_message.action)) {
                var ret = _actions[_message.action](_message);
                if (_message.ack && ret) {
                    if (!ret.then) {
                        ret = Promise.resolve(ret);
                    }
                    ret.then((data) => sendToUiHost({
                        data,
                        toFrontend: true,
                        origin: _message.origin,
                        id: _message.id
                    }));
                }
            }
        } else if (_message.action === "activated") {
            _actions['activated'](_message);
        }
    }

    const extensionOrigin = getExtensionOrigin();
    /*
     * Window messages are taken only where the sender can be told apart from page
     * script: by an origin no page can have, or by being the one frame this page
     * itself created. Anything else here would let page script run the actions above
     * -- executeUserCommand, dialogResponse -- as if Surfingkeys had asked.
     */
    window.addEventListener('message', function (event) {
        const data = event.data;
        if (!data) {
            return;
        }
        if (data.dictorium_data) {
            // make inline query also work on dictorium frame continuously; it is
            // posted by page script, so it may switch the frame on and nothing more
            if (data.dictorium_data.type === "DictoriumViewReady") {
                _actions['activated'](data.dictorium_data);
            }
            return;
        }
        const _message = data.surfingkeys_content_data;
        if (_message === undefined) {
            return;
        }
        if (_message.action === "performInlineQuery" && event.origin === extensionOrigin) {
            // asked by an extension page through its proxyFrame (see performInlineQuery)
            self.performInlineQuery(_message.query, _message.pos, function (pos, queryResult) {
                event.source.postMessage({surfingkeys_content_data: {
                    action: "performInlineQueryResult",
                    pos: pos,
                    result: queryResult
                }}, event.origin);
            });
        } else if (_message.action === "performInlineQueryResult" && _showQueryResult) {
            const proxyFrame = document.getElementById("proxyFrame");
            if (!proxyFrame || event.source !== proxyFrame.contentWindow) {
                return;
            }
            _showQueryResult(_message.pos, _message.result);
        } else {
            return;
        }
        event.stopImmediatePropagation();
    }, true);

    var uiHostDetaching;
    self.attach = function() {
        if (uiHostDetaching) {
            clearTimeout(uiHostDetaching);
            uiHostDetaching = undefined;
        }
        if (!frontendPromise) {
            newFrontEnd();
        }
        Mode.showStatus();
    };

    self.detach = function() {
        if (frontendPromise) {
            frontendPromise.then((uiHost) => {
                uiHostDetaching = setTimeout(function() {
                    uiHost.tryDetach();
                }, 3000);
            });
        }
    };

    return self;
}

export default createFront;
