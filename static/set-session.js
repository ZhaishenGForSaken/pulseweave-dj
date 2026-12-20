/* Set planning and a bounded, decoded look-ahead queue for guided Auto DJ. */
const SET_SESSION_DEFAULTS = Object.freeze({
    duration: 90,
    styles: "Melodic Techno → Progressive House → Peak-Time Techno",
    bpmStart: 124,
    bpmEnd: 135,
    energyArc: "show",
    vocalRatio: 20,
    trackDuration: 120,
    bufferDepth: 3,
});

function boundedNumber(value, min, max, fallback) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.max(min, Math.min(max, Math.round(numeric))) : fallback;
}

function normalizeSetSettings(settings = {}) {
    return {
        duration: boundedNumber(settings.duration, 1, 360, SET_SESSION_DEFAULTS.duration),
        styles: String(settings.styles || "").trim().slice(0, 400) || SET_SESSION_DEFAULTS.styles,
        bpmStart: boundedNumber(settings.bpmStart, 30, 300, SET_SESSION_DEFAULTS.bpmStart),
        bpmEnd: boundedNumber(settings.bpmEnd, 30, 300, SET_SESSION_DEFAULTS.bpmEnd),
        energyArc: ["show", "rise", "steady", "wave"].includes(settings.energyArc)
            ? settings.energyArc : SET_SESSION_DEFAULTS.energyArc,
        vocalRatio: boundedNumber(settings.vocalRatio, 0, 100, SET_SESSION_DEFAULTS.vocalRatio),
        trackDuration: boundedNumber(settings.trackDuration, 30, 240, SET_SESSION_DEFAULTS.trackDuration),
        bufferDepth: boundedNumber(settings.bufferDepth, 2, 3, SET_SESSION_DEFAULTS.bufferDepth),
    };
}

function energyAt(arc, progress) {
    switch (arc) {
        case "rise": return 1.8 + progress * 3.2;
        case "steady": return 3.3;
        case "wave": return 2.8 + 1.5 * Math.sin(progress * Math.PI * 4) ** 2;
        default:
            if (progress < 0.67) return 1.8 + (progress / 0.67) * 3.2;
            if (progress < 0.85) return 5;
            return 5 - ((progress - 0.85) / 0.15) * 2;
    }
}

function planSetTrack(settings, index, projectedSeconds, previous = null, liveKey = null) {
    const progress = Math.max(0, Math.min(1, projectedSeconds / (settings.duration * 60)));
    const styles = settings.styles.split(/(?:→|->|\||；|;)/).map(style => style.trim()).filter(Boolean);
    const style = styles[Math.min(styles.length - 1, Math.floor(progress * styles.length))] || "Electronic dance music";
    const energy = Math.round(energyAt(settings.energyArc, progress) * 10) / 10;
    const stage = settings.energyArc === "show" && progress >= .85 ? "Cool-down"
        : energy < 2.8 ? "Warm-up" : energy < 4.1 ? "Build-up" : "Peak time";
    const bpm = Math.round(settings.bpmStart + (settings.bpmEnd - settings.bpmStart) * progress);
    const vocal = Math.floor((index + 1) * settings.vocalRatio / 100)
        > Math.floor(index * settings.vocalRatio / 100);
    const dynamics = stage === "Cool-down" ? "gradual release of tension, smooth closing groove"
        : energy < 2.8 ? "spacious groove, restrained drums and bass"
        : energy < 4.1 ? "driving groove, rising tension and layered rhythm"
            : "strong kick, powerful bass and high dance-floor energy";
    const parts = [
        style,
        stage,
        bpm + " BPM, stable four-on-the-floor meter",
        dynamics,
        "DJ-friendly extended intro and outro with clean downbeats and mixable percussion",
        vocal ? "brief, original vocal hook with long instrumental sections" : "instrumental, no vocals",
    ];
    if (previous) {
        parts.push("Continue the previous " + previous.style + " " + previous.bpm
            + " BPM groove with a gradual change in energy and musical texture");
    }
    if (liveKey && liveKey !== "Unknown") {
        parts.push("Harmonic character compatible with the current " + liveKey + " track");
    }
    const hooks = [
        "[Chorus]\nFeel the lights begin to move\nEvery beat carries us through\n[Instrumental]",
        "[Chorus]\nDeep into the midnight air\nWe find a rhythm everywhere\n[Instrumental]",
        "[Chorus]\nLet the rhythm pull us near\nLeave the quiet far from here\n[Instrumental]",
        "[Chorus]\nTo the sound we come alive\nOne more pulse and we arrive\n[Instrumental]",
    ];
    return {
        index, projectedSeconds, style, stage, bpm, energy, vocal,
        duration: settings.trackDuration,
        title: style + " · " + stage + " #" + String(index + 1).padStart(2, "0"),
        prompt: parts.join(", "),
        lyrics: vocal ? hooks[index % hooks.length] : "",
    };
}

class SetSessionController {
    constructor() {
        this.settings = {...SET_SESSION_DEFAULTS};
        this.running = false;
        this.items = [];
        this.elapsed = 0;
        this.lastClock = null;
        this.epoch = 0;
        this.sequence = 0;
        this.nextId = 1;
        this.previousPlan = null;
        this.inflight = null;
        this.loading = null;
        this.consecutiveErrors = 0;
        this.retryBlocked = false;
        this.endReason = "";
        this.queueDirty = true;
    }

    el(id) {
        return document.getElementById(id);
    }

    init() {
        const panel = this.el("set-session-panel");
        const queue = this.el("set-queue-panel");
        if (!panel || !queue) return;
        try {
            this.settings = normalizeSetSettings(JSON.parse(localStorage.getItem("pulse-set-settings") || "{}"));
        } catch {}
        this.injectStyles();
        panel.innerHTML = `
            <header class="set-panel-head">
                <div><h2>AI SET · 演出编排</h2><p>设定整场音乐走向，AI 自动准备下一首并连续混音。</p></div>
                <span class="set-pill" id="set-status">待开始</span>
            </header>
            <div class="set-fields">
                <label class="set-wide">风格 / 演出走向 <input id="set-styles" maxlength="400" placeholder="Melodic Techno → Peak-Time Techno"></label>
                <label>目标时长 (分钟) <input id="set-duration" type="number" min="1" max="360"></label>
                <label>起始 BPM <input id="set-bpm-start" type="number" min="30" max="300"></label>
                <label>结束 BPM <input id="set-bpm-end" type="number" min="30" max="300"></label>
                <label>能量曲线 <select id="set-energy-arc"><option value="show">暖场 → 高峰 → 收尾</option><option value="rise">持续升温</option><option value="steady">稳定律动</option><option value="wave">周期起伏</option></select></label>
                <label>人声目标 (%) <input id="set-vocal-ratio" type="number" min="0" max="100"></label>
                <label>单曲目标时长 <select id="set-track-duration"><option value="30">30 秒</option><option value="60">1 分钟</option><option value="120">2 分钟</option><option value="180">3 分钟</option><option value="240">4 分钟</option></select></label>
                <label>预生成缓冲 <select id="set-buffer-depth"><option value="2">2 首</option><option value="3">3 首</option></select></label>
            </div>
            <div class="set-action-row">
                <button class="set-primary" id="set-start">▶ 开始 AI SET</button>
                <button id="set-pause" disabled>暂停编排</button>
                <button id="set-stop" disabled>结束编排</button>
            </div>
            <p class="set-note">保留正在播放和已加载的曲目。可用 → 分隔不同风格。到达目标时长后停止自动编排，当前播放可手动接管。</p>`;
        queue.innerHTML = `
            <header class="set-panel-head">
                <div><h2>UP NEXT · 生成队列</h2><p id="set-queue-caption">等待 AI SET 或手动加载已生成曲目。</p></div>
                <span class="set-pill" id="set-ready-count">0 首就绪</span>
            </header>
            <div class="set-timeline">
                <span id="set-clock">00:00 / 90:00</span>
                <progress id="set-progress" value="0" max="100"></progress>
                <span id="set-stage">待开始</span>
            </div>
            <div id="set-queue-list" class="set-queue-list"></div>
            <div class="set-queue-footer"><p>载入空闲 Deck 后，通过 PFL 与 PLAY 监听；播放中的 Deck 不会被替换。</p><button id="set-clear-queue" title="编排运行时会继续补充新歌">清空待播</button></div>`;
        this.writeFields(this.settings);
        this.el("set-start").onclick = () => this.start();
        this.el("set-pause").onclick = () => setAuto(!auto);
        this.el("set-stop").onclick = () => this.stop();
        this.el("set-clear-queue").onclick = () => {
            this.items = this.items.filter(item => item.state === "generating");
            this.queueDirty = true;
            this.render(true);
        };
        this.el("set-queue-list").onclick = event => {
            const button = event.target.closest("button[data-action]");
            if (button) this.action(button.dataset.action, Number(button.dataset.id));
        };
        this.render(true);
    }

    injectStyles() {
        if (this.el("set-session-styles")) return;
        const style = document.createElement("style");
        style.id = "set-session-styles";
        style.textContent = `
            #set-session-panel,#set-queue-panel{border:1px solid var(--line);border-radius:9px;background:var(--panel);padding:13px;min-width:0}
            .set-panel-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:11px}
            .set-panel-head h2{font-size:13px;letter-spacing:.075em;margin:0 0 4px}
            .set-panel-head p,.set-note,.set-queue-footer p{font-size:11px;color:var(--muted);margin:0;line-height:1.45}
            .set-pill{font-size:11px;border:1px solid #34464c;background:#18272a;border-radius:5px;padding:5px 8px;color:var(--a);white-space:nowrap;font-variant-numeric:tabular-nums}
            .set-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:8px}
            .set-fields label{display:flex;flex-direction:column;gap:4px;min-width:0}
            .set-fields input,.set-fields select{min-width:0;width:100%;font-size:11px;padding:6px}
            .set-fields .set-wide{grid-column:1/-1}
            .set-action-row{display:flex;gap:7px;margin:11px 0 7px;flex-wrap:wrap}
            .set-action-row button{padding:7px 10px;font-size:11px}
            .set-action-row .set-primary{color:#12302d;background:var(--a);border-color:var(--a);font-weight:750}
            .set-timeline{display:grid;grid-template-columns:auto minmax(50px,1fr) auto;gap:8px;align-items:center;font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums;margin-bottom:9px}
            .set-timeline progress{height:9px;width:100%;accent-color:var(--a)}
            .set-queue-list{display:grid;gap:5px;max-height:202px;overflow:auto}
            .set-queue-row{display:grid;grid-template-columns:minmax(95px,1fr) auto auto;align-items:center;gap:7px;padding:7px;border:1px solid var(--line);border-radius:5px;background:#13171d}
            .set-queue-title{font-size:11px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
            .set-queue-detail{font-size:10px;color:var(--muted);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
            .set-queue-state{font-size:10px;color:var(--muted);white-space:nowrap}.set-queue-state[data-state=ready]{color:var(--a)}.set-queue-state[data-state=generating]{color:var(--amber)}.set-queue-state[data-state=error]{color:#ff9ca5}
            .set-queue-controls{display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end}
            .set-queue-controls button,#set-clear-queue{font-size:10px;padding:5px 6px;white-space:nowrap}
            .set-queue-empty{color:var(--muted);padding:12px 4px;border:1px dashed var(--line);border-radius:5px;text-align:center;font-size:11px}
            .set-queue-footer{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:8px}
            @media(max-width:1050px){.set-queue-row{grid-template-columns:minmax(80px,1fr) auto}.set-queue-controls{grid-column:1/-1;justify-content:flex-start}}
        `;
        document.head.appendChild(style);
    }

    writeFields(settings) {
        const fields = {
            "set-duration": settings.duration, "set-styles": settings.styles,
            "set-bpm-start": settings.bpmStart, "set-bpm-end": settings.bpmEnd,
            "set-energy-arc": settings.energyArc, "set-vocal-ratio": settings.vocalRatio,
            "set-track-duration": settings.trackDuration, "set-buffer-depth": settings.bufferDepth,
        };
        Object.entries(fields).forEach(([id, value]) => {
            if (this.el(id)) this.el(id).value = String(value);
        });
    }

    readFields() {
        const value = id => this.el(id)?.value;
        return normalizeSetSettings({
            duration: value("set-duration"), styles: value("set-styles"),
            bpmStart: value("set-bpm-start"), bpmEnd: value("set-bpm-end"),
            energyArc: value("set-energy-arc"), vocalRatio: value("set-vocal-ratio"),
            trackDuration: value("set-track-duration"), bufferDepth: value("set-buffer-depth"),
        });
    }

    async start(settings) {
        if (this.running) return;
        this.settings = settings ? normalizeSetSettings(settings) : this.readFields();
        this.writeFields(this.settings);
        try { localStorage.setItem("pulse-set-settings", JSON.stringify(this.settings)); } catch {}
        this.epoch++;
        this.running = true;
        this.items = [];
        this.elapsed = 0;
        this.lastClock = null;
        this.sequence = 0;
        this.previousPlan = null;
        this.consecutiveErrors = 0;
        this.retryBlocked = false;
        this.endReason = "";
        for (const d of Object.values(decks)) {
            d.setRetired = false;
            d.setItem = null;
        }
        this.queueDirty = true;
        this.render(true);
        try {
            await audioReady();
            if (this.running) setAuto(true);
        } catch (error) {
            this.stop("音频初始化失败");
            notify(error.message, true);
        }
    }

    stop(reason = "已结束") {
        if (!this.running) return;
        this.running = false;
        this.epoch++;
        this.lastClock = null;
        this.endReason = reason;
        // Completed audio remains available to load manually; unfinished plans are discarded.
        this.items = this.items.filter(item => item.state === "ready");
        this.queueDirty = true;
        setAuto(false);
        this.render(true);
        notify(reason === "已达目标时长" ? "已达设定时长，当前歌曲继续播放" : "演出编排已结束，当前播放保持不变");
    }

    deckReady(deck) {
        return !!(deck?.buffer && !deck.generating && !deck.setRetired &&
            !["ERROR", "ENDED"].includes(deck.status) &&
            (deck.playing || deck.offset < deck.buffer.duration - .1));
    }

    readyCount() {
        return this.items.filter(item => item.state === "ready").length;
    }

    retire(deck) {
        deck.setRetired = true;
        deck.setItem = null;
    }

    netDuration(seconds, bpm) {
        const barCount = Number(this.el("fade-bars")?.value) || 8;
        const overlap = barCount * 4 * 60 / (bpm || this.settings.bpmStart);
        return Math.max(seconds * 0.5, seconds - overlap);
    }

    forecast() {
        let projected = this.elapsed;
        for (const d of Object.values(decks)) {
            if (!this.deckReady(d)) continue;
            const seconds = d.playing ? Math.max(0, remaining(d)) : d.buffer.duration / d.rate;
            projected += this.netDuration(seconds, d.bpm * d.rate);
        }
        for (const item of this.items) {
            if (item.state !== "error" || item.attempts < 2) {
                projected += this.netDuration(item.duration || item.plan.duration, item.plan.bpm);
            }
        }
        return projected;
    }

    makeItem() {
        const current = active ? decks[active] : Object.values(decks).find(deck => deck.playing);
        const liveKey = current?.key?.confidence >= .65 ? current.key.name : null;
        const plan = planSetTrack(this.settings, this.sequence++, this.forecast(), this.previousPlan, liveKey);
        this.previousPlan = plan;
        return {id: this.nextId++, plan, state: "queued", attempts: 0, error: "", retryAt: 0, buffer: null};
    }

    tick() {
        if (!this.running) {
            if (this.queueDirty) this.render(true);
            return;
        }
        const now = context?.currentTime;
        const playing = Object.values(decks).some(d => d.playing && now >= d.started);
        if (auto && playing && Number.isFinite(now)) {
            if (this.lastClock !== null) this.elapsed += Math.max(0, now - this.lastClock);
            this.lastClock = now;
        } else {
            this.lastClock = null;
        }
        if (this.elapsed >= this.settings.duration * 60) {
            this.stop("已达目标时长");
            return;
        }
        if (auto && context && !transition && !pendingTransition) this.pump();
        this.render();
    }

    pump() {
        if (!this.running || !auto || this.inflight || this.retryBlocked) return;
        if (Object.values(decks).some(d => d.generating) || this.loading) return;
        const current = (active && decks[active]?.playing) ? decks[active]
            : Object.values(decks).find(deck => deck.playing);
        // Install a decoded standby first. Starting another speculative
        // generation before that would unnecessarily delay its bridge.
        if (this.readyCount() && (current ? !this.deckReady(other(current))
            : !Object.values(decks).some(deck => this.deckReady(deck)))) return;
        // A bridge required for the next live transition takes priority over
        // speculative generations further down the queue.
        if (bridgeJob && !bridge && !bridgeJob.failed) return;
        const usesBridge = this.el("ai-bridge")?.checked && config.mode !== "demo" && config.mode !== "generic";
        if (usesBridge && current && this.deckReady(other(current)) && !bridge && !bridgeJob?.failed) return;
        let item = this.items.find(entry => entry.state === "queued" || (
            entry.state === "error" && entry.attempts < 2 && Date.now() >= entry.retryAt));
        const plannedCount = this.items.filter(entry => entry.state !== "error" || entry.attempts < 2).length;
        if (!item && plannedCount < this.settings.bufferDepth && this.forecast() < this.settings.duration * 60) {
            const retiredErrors = this.items.filter(entry => entry.state === "error" && entry.attempts >= 2);
            if (retiredErrors.length >= 3) this.items.splice(this.items.indexOf(retiredErrors[0]), 1);
            item = this.makeItem();
            this.items.push(item);
        }
        if (!item) return;
        this.generateItem(item);
    }

    async generateItem(item) {
        const epoch = this.epoch;
        const job = {item, epoch};
        this.inflight = job;
        item.state = "generating";
        item.attempts++;
        item.error = "";
        this.queueDirty = true;
        this.render(true);
        try {
            await audioReady();
            const response = await fetch("/generate", {
                method: "POST",
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify({
                    ...config, prompt: item.plan.prompt, lyrics: item.plan.lyrics,
                    bpm: item.plan.bpm, duration: item.plan.duration, deck: "queue",
                    save: config.save_tracks === true,
                }),
            });
            if (!response.ok) {
                const body = await response.json().catch(() => ({detail: response.statusText}));
                throw new Error(body.detail || "生成失败");
            }
            refreshSessionCache(response);
            const bpm = Number(response.headers.get("X-Track-BPM")) || item.plan.bpm;
            if (epoch !== this.epoch || !this.items.includes(item)) return;
            const buffer = await context.decodeAudioData(await response.arrayBuffer());
            if (epoch !== this.epoch || !this.items.includes(item)) return;
            if (!buffer.duration || buffer.duration < .1) throw new Error("音频解码失败");
            item.buffer = buffer;
            item.duration = buffer.duration;
            item.bpm = bpm;
            item.state = "ready";
            this.consecutiveErrors = 0;
        } catch (error) {
            if (epoch !== this.epoch || !this.items.includes(item)) return;
            item.state = "error";
            item.error = error.message;
            item.retryAt = Date.now() + 15000;
            this.consecutiveErrors++;
            if (this.consecutiveErrors >= 3) {
                this.retryBlocked = true;
                notify("队列生成已暂停，请检查模型 / API 并重试", true);
            }
        } finally {
            if (this.inflight === job) this.inflight = null;
            this.queueDirty = true;
            this.render(true);
        }
    }

    async loadNext(deck, id = null, manual = false) {
        if ((!this.running && !manual) || !deck || deck.playing || deck.generating
            || this.loading || transition || pendingTransition) return false;
        const index = this.items.findIndex(item => item.state === "ready" && (id === null || item.id === id));
        if (index === -1) return false;
        const item = this.items.splice(index, 1)[0];
        const epoch = this.epoch;
        const previous = this.deckReady(deck) ? deck.setItem : null;
        this.loading = {deck, item};
        deck.generating = true;
        const oldStatus = deck.status;
        setStatus(deck, "GENERATING", "正在加载预生成歌曲…");
        for (const button of ["generate-", "import-", "play-"]) this.el(button + deck.id).disabled = true;
        this.queueDirty = true;
        this.render(true);
        try {
            await audioReady();
            if (!manual && (!this.running || epoch !== this.epoch)) {
                if (epoch === this.epoch || !this.running) this.items.splice(index, 0, item);
                setStatus(deck, oldStatus, "已取消队列加载");
                return false;
            }
            await installTrack(deck, item.buffer, item.plan.title, item.bpm, true);
            deck.setItem = item;
            deck.setRetired = false;
            setStatus(deck, "READY", "预生成队列 · 已就绪");
            if (previous && previous !== item && !this.items.includes(previous)) {
                this.items.unshift(previous);
            }
            if (manual) notify("已载入 Deck " + deck.id.toUpperCase() + "，请保持主输出在当前侧，再通过 PFL 与 PLAY 试听");
            return true;
        } catch (error) {
            if (epoch === this.epoch || manual) this.items.splice(index, 0, item);
            setStatus(deck, oldStatus, "载入失败：" + error.message);
            notify("载入队列曲目失败：" + error.message, true);
            return false;
        } finally {
            deck.generating = false;
            this.loading = null;
            for (const button of ["generate-", "import-", "play-"]) this.el(button + deck.id).disabled = false;
            this.queueDirty = true;
            this.render(true);
        }
    }

    action(action, id) {
        const index = this.items.findIndex(item => item.id === id);
        if (index === -1) return;
        const item = this.items[index];
        if (action === "load") {
            const activeDeck = active ? decks[active] : null;
            const idle = activeDeck ? other(activeDeck) : Object.values(decks).find(d => !d.playing && !d.generating);
            if (!idle || idle.playing || idle.generating || transition || pendingTransition) {
                notify("等待空闲 Deck 后再载入", true);
                return;
            }
            // A deliberate audition must not cause Auto DJ to start or
            // transition into this track before the operator is ready.
            if (auto) setAuto(false);
            this.loadNext(idle, id, true);
        } else if (action === "up" || action === "down") {
            const destination = index + (action === "up" ? -1 : 1);
            if (destination >= 0 && destination < this.items.length) {
                [this.items[index], this.items[destination]] = [this.items[destination], this.items[index]];
            }
        } else if (action === "remove" && item.state !== "generating") {
            this.items.splice(index, 1);
            if (!this.items.some(entry => entry.state === "error")) {
                this.retryBlocked = false;
                this.consecutiveErrors = 0;
            }
        } else if (action === "retry" && item.state !== "generating" && this.running) {
            item.state = "queued";
            item.buffer = null;
            item.attempts = 0;
            item.retryAt = 0;
            this.retryBlocked = false;
            this.consecutiveErrors = 0;
        }
        this.queueDirty = true;
        this.render(true);
    }

    render(forceQueue = false) {
        if (!this.el("set-status")) return;
        const status = this.running ? (typeof auto !== "undefined" && auto ? "编排中" : "已暂停") : (this.endReason || "待开始");
        this.el("set-status").textContent = status;
        this.el("set-start").disabled = this.running;
        this.el("set-pause").disabled = !this.running;
        this.el("set-pause").textContent = typeof auto !== "undefined" && auto ? "暂停编排" : "继续编排";
        this.el("set-stop").disabled = !this.running;
        for (const input of document.querySelectorAll("#set-session-panel .set-fields input,#set-session-panel .set-fields select")) {
            input.disabled = this.running;
        }
        const target = this.settings.duration * 60;
        const format = seconds => String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
        this.el("set-clock").textContent = format(this.elapsed) + " / " + format(target);
        this.el("set-progress").value = Math.min(100, this.elapsed / target * 100);
        const stage = this.running ? planSetTrack(this.settings, 0, this.elapsed).stage : status;
        this.el("set-stage").textContent = stage;
        this.el("set-ready-count").textContent = this.readyCount() + " / " + this.settings.bufferDepth + " 首就绪";
        const activeItem = typeof active !== "undefined" && active ? decks[active]?.setItem : null;
        const nowPlaying = activeItem ? "当前 " + activeItem.plan.title + " · " : "";
        const caption = this.retryBlocked ? "生成暂缓：检查模型 / API 并重试"
            : this.loading ? "正在载入预生成曲目"
                : this.inflight ? (this.inflight.epoch === this.epoch ? "后台生成中" : "等待上次模型请求完成")
                    : this.running ? "保持候场队列，等待下一次切换" : "已生成曲目可载入空闲 Deck";
        this.el("set-queue-caption").textContent = nowPlaying + caption;
        this.el("set-clear-queue").disabled = !this.items.some(item => item.state !== "generating");
        if (forceQueue || this.queueDirty) {
            this.queueDirty = false;
            this.renderQueue();
        }
    }

    renderQueue() {
        const list = this.el("set-queue-list");
        list.replaceChildren();
        if (!this.items.length) {
            const empty = document.createElement("div");
            empty.className = "set-queue-empty";
            empty.textContent = this.running ? "队列准备中，首首曲目完成后自动载入。" : "暂无待播音乐";
            list.appendChild(empty);
            return;
        }
        const labels = {queued: "等待", generating: "生成中", ready: "✓ 就绪", error: "失败"};
        this.items.forEach((item, index) => {
            const row = document.createElement("div");
            row.className = "set-queue-row";
            const metadata = document.createElement("div");
            metadata.style.minWidth = "0";
            const title = document.createElement("div");
            title.className = "set-queue-title";
            title.textContent = item.plan.title;
            title.title = item.plan.prompt;
            const detail = document.createElement("div");
            detail.className = "set-queue-detail";
            detail.textContent = item.state === "error" ? item.error
                : (item.bpm || item.plan.bpm) + " BPM · 能量 " + item.plan.energy +
                    " · " + (item.plan.vocal ? "人声" : "器乐") + " · " +
                    Math.round(item.duration || item.plan.duration) + "s";
            detail.title = detail.textContent;
            metadata.append(title, detail);
            const state = document.createElement("span");
            state.className = "set-queue-state";
            state.dataset.state = item.state;
            state.textContent = labels[item.state];
            const controls = document.createElement("div");
            controls.className = "set-queue-controls";
            const button = (action, label, disabled = false, hint = "") => {
                const element = document.createElement("button");
                element.dataset.id = item.id;
                element.dataset.action = action;
                element.textContent = label;
                element.disabled = disabled;
                if (hint) element.title = hint;
                controls.appendChild(element);
            };
            button("up", "↑", index === 0, "向前排播");
            button("down", "↓", index === this.items.length - 1, "向后排播");
            button("load", "载入 / 试听", item.state !== "ready");
            button("retry", item.state === "error" ? "重试" : "重生", item.state === "generating" || !this.running);
            button("remove", "移除", item.state === "generating");
            row.append(metadata, state, controls);
            list.appendChild(row);
        });
    }
}

const setSession = new SetSessionController();
if (typeof module !== "undefined" && module.exports) {
    module.exports = {normalizeSetSettings, planSetTrack, energyAt, SetSessionController};
}
