
// ==UserScript==
// @name         B站 AI 智能内容过滤器
// @namespace    https://tampermonkey.net/
// @version      1.0
// @description  IndexedDB + DeepSeek + DOM视频识别
// @match        https://www.bilibili.com/*
// @grant        GM_xmlhttpRequest
// @connect      api.deepseek.com
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ==========================================
    // 1. 基础配置
    // ==========================================

    const API_KEY = "你的deepseekAPIkey";

    const API_URL = "https://api.deepseek.com/chat/completions";

    // 按实际账号支持的模型名称修改
    const MODEL = "deepseek-chat";

    const DB_NAME = "BiliAI_Filter_DB";
    const DB_VERSION = 1;

    const BATCH_SIZE = 8;

    let db = null;
    let scanning = false;
    let scanAgain = false;
    let scanTimer = null;

    // 内存缓存，避免重复请求
    const resultCache = new Map();

    // ==========================================
    // 2. IndexedDB 数据库
    // ==========================================

    function openDB() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onupgradeneeded = (event) => {
                const database = event.target.result;

                if (!database.objectStoreNames.contains("keywords")) {
                    const store = database.createObjectStore(
                        "keywords",
                        { keyPath: "id", autoIncrement: true }
                    );

                    store.createIndex("type", "type", {
                        unique: false
                    });
                }
            };

            request.onsuccess = () => {
                db = request.result;
                resolve(db);
            };

            request.onerror = () => reject(request.error);
        });
    }

    function dbTransaction(mode, callback) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction("keywords", mode);
            const store = tx.objectStore("keywords");

            let result;

            try {
                result = callback(store);
            } catch (error) {
                reject(error);
                return;
            }

            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }

    async function getKeywords() {
        return new Promise((resolve, reject) => {
            const tx = db.transaction("keywords", "readonly");
            const request = tx.objectStore("keywords").getAll();

            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    async function addKeyword(type, word) {
        word = word.trim();

        if (!word) return;

        const all = await getKeywords();

        if (all.some(x =>
            x.type === type &&
            x.word.toLowerCase() === word.toLowerCase()
        )) {
            alert("这个关键词已经存在！");
            return;
        }

        await dbTransaction("readwrite", store => {
            store.add({
                type,
                word,
                createdAt: Date.now()
            });
        });

        renderKeywords();
        scheduleScan();
    }

    async function editKeyword(id, oldWord) {
        const word = prompt("修改关键词：", oldWord);

        if (!word || !word.trim()) return;

        const all = await getKeywords();
        const item = all.find(x => x.id === id);

        if (!item) return;

        item.word = word.trim();

        await dbTransaction("readwrite", store => {
            store.put(item);
        });

        // 关键词发生变化，清空缓存
        resultCache.clear();

        renderKeywords();
        scheduleScan();
    }

    async function deleteKeyword(id) {
        if (!confirm("确定删除这个关键词吗？")) return;

        await dbTransaction("readwrite", store => {
            store.delete(id);
        });

        resultCache.clear();

        renderKeywords();
        scheduleScan();
    }

    // ==========================================
    // 3. DOM 视频对象识别与聚合
    // ==========================================

    const CARD_SELECTOR = [
        ".bili-video-card",
        ".bili-video-card__wrap",
        ".video-card",
        ".feed-card",
        ".video-page-card",
        ".recommend-video-card"
    ].join(",");

    function normalizeURL(href) {
        try {
            const url = new URL(href, location.href);

            if (!/\/video\/(?:BV[\w]+|av\d+)/i.test(url.pathname)) {
                return null;
            }

            return url.origin + url.pathname;
        } catch {
            return null;
        }
    }

    function findVideoCard(anchor) {
        let card = anchor.closest(CARD_SELECTOR);

        if (card) return card;

        // 对未覆盖的 B 站页面结构进行兜底
        let parent = anchor.parentElement;

        for (let i = 0; parent && i < 6; i++) {
            const text = parent.innerText || "";

            if (
                parent.querySelector("img") &&
                text.length > 15 &&
                text.length < 2500
            ) {
                return parent;
            }

            parent = parent.parentElement;
        }

        return null;
    }

    function extractVideoObjects() {
        const anchors = document.querySelectorAll(
            'a[href*="/video/"]'
        );

        const videoMap = new Map();

        anchors.forEach(anchor => {
            const url = normalizeURL(anchor.href);

            if (!url) return;

            const card = findVideoCard(anchor);

            if (!card) return;

            if (card === document.body ||
                card === document.documentElement) return;

            const title =
                anchor.getAttribute("title") ||
                anchor.getAttribute("aria-label") ||
                anchor.innerText.trim() ||
                card.querySelector("img")?.alt ||
                "";

            if (!title) return;

            const text = (card.innerText || "")
                .replace(/\s+/g, " ")
                .slice(0, 1200);

            const author =
                card.querySelector(
                    ".bili-video-card__info--author, .up-name"
                )?.innerText?.trim() || "";

            // 一个视频可能有多个链接，只保留一个对象
            if (!videoMap.has(url)) {
                const fingerprint = [
                    url,
                    title.trim(),
                    text.slice(0, 300),
                    author
                ].join("|");

                videoMap.set(url, {
                    id: url,
                    url,
                    title: title.trim(),
                    author,
                    description: text,
                    fingerprint,
                    element: card
                });
            }
        });

        return [...videoMap.values()];
    }

    // ==========================================
    // 4. DeepSeek API
    // ==========================================

    function requestDeepSeek(messages) {
        return new Promise((resolve, reject) => {

            GM_xmlhttpRequest({
                method: "POST",
                url: API_URL,

                headers: {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer " + API_KEY
                },

                data: JSON.stringify({
                    model: MODEL,
                    messages,
                    temperature: 0.1,
                    response_format: {
                        type: "json_object"
                    }
                }),

                timeout: 45000,

                onload(response) {
                    if (response.status !== 200) {
                        reject(
                            new Error(
                                "HTTP " + response.status +
                                ": " + response.responseText
                            )
                        );
                        return;
                    }

                    try {
                        const data = JSON.parse(response.responseText);

                        const content =
                            data.choices?.[0]?.message?.content;

                        if (!content) {
                            throw new Error("模型没有返回内容");
                        }

                        resolve(content);

                    } catch (error) {
                        reject(error);
                    }
                },

                onerror() {
                    reject(new Error("网络请求失败"));
                },

                ontimeout() {
                    reject(new Error("请求超时"));
                }
            });
        });
    }

    // ==========================================
    // 5. AI 返回格式校验与重试
    // ==========================================

    function parseAIResult(raw, videos) {

        // 兼容模型意外返回 Markdown 代码块
        const cleaned = raw
            .replace(/```json/gi, "")
            .replace(/```/g, "")
            .trim();

        const data = JSON.parse(cleaned);

        if (!data || !Array.isArray(data.items)) {
            throw new Error("缺少 items 数组");
        }

        const expectedIDs = new Set(videos.map(v => v.id));

        const returnedIDs = new Set();

        for (const item of data.items) {

            if (
                typeof item.id !== "string" ||
                typeof item.is_entertainment !== "boolean" ||
                !expectedIDs.has(item.id)
            ) {
                throw new Error("返回字段或 ID 不符合要求");
            }

            if (returnedIDs.has(item.id)) {
                throw new Error("出现重复 ID");
            }

            returnedIDs.add(item.id);
        }

        if (returnedIDs.size !== expectedIDs.size) {
            throw new Error("返回的视频数量不完整");
        }

        return data.items;
    }

    async function analyzeVideos(videos, keywords) {

        const blacklist = keywords
            .filter(x => x.type === "black")
            .map(x => x.word);

        const whitelist = keywords
            .filter(x => x.type === "white")
            .map(x => x.word);

        const input = videos.map(v => ({
            id: v.id,
            title: v.title,
            author: v.author,
            description: v.description
        }));

        const systemPrompt = `
你是一个网页内容语义分类引擎。

你的任务是判断视频是否属于用户定义的娱乐向内容。

判断时需要结合：
1. 视频标题
2. UP主
3. 视频描述
4. 用户提供的黑名单和白名单关键词

关键词匹配不能只依靠字面完全相同。
需要进行语义联想、近义词识别、主题关联和上下文分析。

例如：
黑名单包含"明星八卦"，则娱乐圈绯闻、明星私生活、
饭圈争论等相关内容也可能属于需要屏蔽的范围。

但不能因为出现某个关键词就机械地分类，
必须考虑视频的实际主题。

规则：
1. 白名单优先级高于黑名单。
2. 与白名单明确相关的内容必须保留。
3. 只对符合黑名单语义范围的内容进行屏蔽。
4. 不确定时默认屏蔽。
5. 不允许遗漏任何视频。
6. 必须使用原始视频 ID。

严格返回以下 JSON 格式，不要输出其他文字：

{
  "items": [
    {
      "id": "视频原始ID",
      "is_entertainment": true,
      "matched_keywords": ["相关关键词"],
      "reason": "简短判断理由",
      "confidence": 0.95
    }
  ]
}

is_entertainment:
true 表示需要隐藏
false 表示保留
`;

        const userPrompt = `
黑名单：
${JSON.stringify(blacklist)}

白名单：
${JSON.stringify(whitelist)}

待分析视频：
${JSON.stringify(input)}

请逐一分析所有视频，并严格返回指定 JSON。
`;

        const messages = [
            {
                role: "system",
                content: systemPrompt
            },
            {
                role: "user",
                content: userPrompt
            }
        ];

        let lastError;

        // 最多请求两次
        for (let attempt = 0; attempt < 2; attempt++) {

            try {
                const raw = await requestDeepSeek(messages);

                return parseAIResult(raw, videos);

            } catch (error) {

                lastError = error;

                console.warn(
                    "[BiliAI] AI格式错误或请求失败，尝试次数：",
                    attempt + 1,
                    error
                );

                if (attempt === 0) {
                    messages.push({
                        role: "user",
                        content: `
你上一次的返回结果不符合要求。

错误原因：${error.message}

请重新分析全部视频。
必须返回完整、合法的 JSON。
必须包含全部视频 ID。
每个 is_entertainment 必须是布尔值。
不要输出 Markdown 或其他文字。
`
                    });
                }
            }
        }

        throw lastError;
    }

    // ==========================================
    // 6. DOM 隐藏与恢复
    // ==========================================

    function hideVideo(video) {

        const element = video.element;

        if (!element || !element.isConnected) return;

        if (!element.dataset.tmOriginalDisplaySaved) {
            element.dataset.tmOriginalDisplaySaved = "1";

            element.dataset.tmOriginalDisplay =
                element.style.getPropertyValue("display");

            element.dataset.tmOriginalPriority =
                element.style.getPropertyPriority("display");
        }

        element.dataset.tmAiHidden = "1";

        element.style.setProperty(
            "display",
            "none",
            "important"
        );
    }

    function restoreVideo(video) {

        const element = video.element;

        if (!element) return;

        if (element.dataset.tmAiHidden !== "1") return;

        const original =
            element.dataset.tmOriginalDisplay || "";

        const priority =
            element.dataset.tmOriginalPriority || "";

        if (original) {
            element.style.setProperty(
                "display",
                original,
                priority
            );
        } else {
            element.style.removeProperty("display");
        }

        delete element.dataset.tmAiHidden;
        delete element.dataset.tmOriginalDisplaySaved;
        delete element.dataset.tmOriginalDisplay;
        delete element.dataset.tmOriginalPriority;
    }

    function applyResult(video, result) {

        if (result.is_entertainment) {
            hideVideo(video);
        } else {
            restoreVideo(video);
        }

        video.element.dataset.tmAiFingerprint =
            video.fingerprint;
    }

    // ==========================================
    // 7. 扫描与批量处理
    // ==========================================

    function updateStatus(text) {
        const node = document.getElementById("bai-status");

        if (node) node.textContent = text;
    }

    async function scanPage() {

        if (scanning) {
            scanAgain = true;
            return;
        }

        scanning = true;

        try {

            updateStatus("正在扫描网页...");

            const keywords = await getKeywords();

            const videos = extractVideoObjects();

            let pending = [];

            for (const video of videos) {

                const element = video.element;

                // 同一 DOM、同一内容不重复处理
                if (
                    element.dataset.tmAiFingerprint ===
                    video.fingerprint
                ) {
                    continue;
                }

                const cached = resultCache.get(video.fingerprint);

                if (cached) {
                    applyResult(video, cached);
                    continue;
                }

                pending.push(video);
            }

            if (pending.length === 0) {
                updateStatus(
                    `扫描完成：${videos.length} 个视频，无新增任务`
                );
                return;
            }

            const total = pending.length;
            let finished = 0;

            while (pending.length > 0) {

                const batch = pending.splice(0, BATCH_SIZE);

                updateStatus(
                    `AI分析中：${finished}/${total}`
                );

                try {

                    const results = await analyzeVideos(
                        batch,
                        keywords
                    );

                    const resultMap = new Map(
                        results.map(r => [r.id, r])
                    );

                    for (const video of batch) {

                        const result = resultMap.get(video.id);

                        if (!result) continue;

                        resultCache.set(
                            video.fingerprint,
                            result
                        );

                        // 只操作仍然存在于网页中的节点
                        if (video.element.isConnected) {
                            applyResult(video, result);
                        }
                    }

                } catch (error) {

                    console.error(
                        "[BiliAI] 本批次处理失败：",
                        error
                    );

                    updateStatus(
                        "AI请求失败：" + error.message
                    );
                }

                finished += batch.length;
            }

            updateStatus(
                `扫描完成：共 ${videos.length} 个视频`
            );

        } catch (error) {

            console.error("[BiliAI]", error);

            updateStatus("扫描异常：" + error.message);

        } finally {

            scanning = false;

            if (scanAgain) {
                scanAgain = false;
                scheduleScan();
            }
        }
    }

    function scheduleScan() {
        clearTimeout(scanTimer);

        scanTimer = setTimeout(scanPage, 700);
    }

    // ==========================================
    // 8. 悬浮窗 UI
    // ==========================================


function createPanel() {

    const style = document.createElement("style");

    style.textContent = `
    #bai-panel {
        position:fixed;
        top:120px;
        right:25px;
        width:300px;
        z-index:2147483647;
        background:#202127;
        color:white;
        border:1px solid #555;
        border-radius:12px;
        font-size:13px;
        box-shadow:0 5px 25px #0006;
        font-family:Arial,sans-serif;
    }

    #bai-header {
        padding:12px;
        background:#30333d;
        border-radius:12px 12px 0 0;
        cursor:move;
        display:flex;
        justify-content:space-between;
        align-items:center;
    }

    #bai-body {
        padding:12px;
        max-height:420px;
        overflow-y:auto;
    }

    #bai-panel button {
        cursor:pointer;
        border:0;
        border-radius:6px;
        padding:8px;
        margin:3px;
    }

    .bai-menu-btn {
        display:block;
        width:100%;
        text-align:left;
        background:#30333d;
        color:white;
        padding:12px !important;
        margin:7px 0 !important;
    }

    .bai-menu-btn:hover {
        background:#454958;
    }

    .bai-item {
        display:flex;
        justify-content:space-between;
        align-items:center;
        gap:4px;
        padding:7px;
        background:#30333d;
        margin-top:5px;
        border-radius:5px;
    }

    .bai-item span {
        overflow-wrap:anywhere;
        flex:1;
    }

    #bai-panel input {
        width:100%;
        box-sizing:border-box;
        padding:9px;
        margin:8px 0;
        border-radius:5px;
        border:1px solid #666;
        background:#30333d;
        color:white;
    }

    .bai-page {
        display:none;
    }

    #bai-mini {
        position:fixed;
        top:120px;
        right:20px;
        z-index:2147483647;
        padding:10px 14px;
        background:#202127;
        color:white;
        border-radius:10px;
        cursor:pointer;
        display:none;
    }
    `;

    document.head.appendChild(style);

    const panel = document.createElement("div");
    panel.id = "bai-panel";

    panel.innerHTML = `
        <div id="bai-header">
            <strong>AI 视频过滤器</strong>

            <div>
                <button id="bai-collapse">－</button>
                <button id="bai-hide">×</button>
            </div>
        </div>

        <div id="bai-body">

            <!-- 一级菜单 -->
            <div id="bai-main" class="bai-page">

                <div id="bai-status">
                    正在初始化...
                </div>

                <button id="bai-scan"
                    class="bai-menu-btn"
                    style="background:#285d9e">
                    <span>↻</span> 立即扫描网页
                </button>

                <button id="bai-open-black"
                    class="bai-menu-btn">
                    <span style="color:#ff7777">●</span>
                    黑名单管理
                    <span style="float:right">›</span>
                </button>

                <button id="bai-open-white"
                    class="bai-menu-btn">
                    <span style="color:#64d69b">●</span>
                    白名单管理
                    <span style="float:right">›</span>
                </button>

            </div>

            <!-- 黑名单二级菜单 -->
            <div id="bai-black-page" class="bai-page">

                <button class="bai-back">← 返回</button>

                <h3 style="color:#ff7777">
                    黑名单管理
                </h3>

                <div id="bai-black-list"></div>

                <input id="bai-black-input"
                    placeholder="输入需要屏蔽的关键词">

                <button id="bai-black-add"
                    style="background:#bd4545;color:white;width:100%">
                    + 添加黑名单关键词
                </button>

            </div>

            <!-- 白名单二级菜单 -->
            <div id="bai-white-page" class="bai-page">

                <button class="bai-back">← 返回</button>

                <h3 style="color:#64d69b">
                    白名单管理
                </h3>

                <div id="bai-white-list"></div>

                <input id="bai-white-input"
                    placeholder="输入需要保留的关键词">

                <button id="bai-white-add"
                    style="background:#278c60;color:white;width:100%">
                    + 添加白名单关键词
                </button>

            </div>

        </div>
    `;

    document.body.appendChild(panel);

    const mini = document.createElement("div");
    mini.id = "bai-mini";
    mini.textContent = "AI过滤器";
    document.body.appendChild(mini);

    // 页面切换
    function showPage(pageID) {

        document.querySelectorAll(".bai-page").forEach(page => {
            page.style.display = "none";
        });

        document.getElementById(pageID).style.display = "block";
    }

    showPage("bai-main");

    document.getElementById("bai-open-black").onclick = () => {
        showPage("bai-black-page");
        renderKeywords();
    };

    document.getElementById("bai-open-white").onclick = () => {
        showPage("bai-white-page");
        renderKeywords();
    };

    document.querySelectorAll(".bai-back").forEach(button => {
        button.onclick = () => showPage("bai-main");
    });

    // 折叠
    document.getElementById("bai-collapse").onclick = () => {

        const body = document.getElementById("bai-body");

        body.style.display =
            body.style.display === "none" ? "block" : "none";
    };

    // 隐藏
    document.getElementById("bai-hide").onclick = () => {
        panel.style.display = "none";
        mini.style.display = "block";
    };

    mini.onclick = () => {
        panel.style.display = "block";
        mini.style.display = "none";
    };

    // 手动扫描
    document.getElementById("bai-scan").onclick = scheduleScan;

    // 添加黑名单
    document.getElementById("bai-black-add").onclick = async () => {

        const input = document.getElementById("bai-black-input");

        await addKeyword("black", input.value);

        input.value = "";
    };

    // 添加白名单
    document.getElementById("bai-white-add").onclick = async () => {

        const input = document.getElementById("bai-white-input");

        await addKeyword("white", input.value);

        input.value = "";
    };

    // 拖动
    const header = document.getElementById("bai-header");

    header.addEventListener("pointerdown", event => {

        if (event.target.closest("button")) return;

        const rect = panel.getBoundingClientRect();

        const offsetX = event.clientX - rect.left;
        const offsetY = event.clientY - rect.top;

        header.setPointerCapture(event.pointerId);

        function move(e) {

            panel.style.left =
                Math.max(0, e.clientX - offsetX) + "px";

            panel.style.top =
                Math.max(0, e.clientY - offsetY) + "px";

            panel.style.right = "auto";
        }

        function up() {
            header.removeEventListener("pointermove", move);
            header.removeEventListener("pointerup", up);
        }

        header.addEventListener("pointermove", move);
        header.addEventListener("pointerup", up);
    });
}


    // ==========================================
    // 9. 关键词列表渲染
    // ==========================================


async function renderKeywords() {

    const keywords = await getKeywords();

    const black = keywords.filter(x => x.type === "black");
    const white = keywords.filter(x => x.type === "white");

    function renderList(items, elementID) {

        const container = document.getElementById(elementID);

        if (!container) return;

        container.replaceChildren();

        if (items.length === 0) {

            const empty = document.createElement("div");

            empty.textContent = "暂无关键词";
            empty.style.cssText =
                "color:#999;padding:15px;text-align:center";

            container.appendChild(empty);
            return;
        }

        items.forEach(item => {

            const row = document.createElement("div");
            row.className = "bai-item";

            const word = document.createElement("span");
            word.textContent = item.word;

            const edit = document.createElement("button");
            edit.textContent = "修改";
            edit.style.cssText =
                "background:#666;color:white";

            edit.onclick = () => {
                editKeyword(item.id, item.word);
            };

            const del = document.createElement("button");
            del.textContent = "删除";
            del.style.cssText =
                "background:#a33;color:white";

            del.onclick = () => {
                deleteKeyword(item.id);
            };

            row.append(word, edit, del);

            container.appendChild(row);
        });
    }

    renderList(black, "bai-black-list");
    renderList(white, "bai-white-list");
}


    // ==========================================
    // 10. 网页变化监听
    // ==========================================

    function observePage() {

        const observer = new MutationObserver(() => {
            scheduleScan();
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true,
            characterData: true
        });

        // 页面前进后退
        window.addEventListener("popstate", scheduleScan);
        window.addEventListener("hashchange", scheduleScan);
    }

    // ==========================================
    // 11. 初始化
    // ==========================================

    async function init() {

        if (
            !API_KEY ||
            API_KEY === "在这里填写你的DeepSeek_API_Key"
        ) {
            alert("请先在油猴脚本中填写 DeepSeek API Key！");
            return;
        }

        try {

            await openDB();

            createPanel();

            await renderKeywords();

            observePage();

            await scanPage();

            console.log("[BiliAI] 初始化成功");

        } catch (error) {

            console.error("[BiliAI] 初始化失败", error);

            alert("AI过滤器初始化失败：" + error.message);
        }
    }

    init();

})();
