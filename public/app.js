const SETTINGS = "settings";

const state = {
  scripts: [],
  active: null,
  drafts: new Map(),
  webhookConfigured: false,
  webhook: "",
  dailyTime: "1000",
  dailyAt: "10:00",
};

const el = {
  nav: document.getElementById("nav"),
  tabbar: document.getElementById("tabbar"),
  panel: document.getElementById("panel"),
  title: document.getElementById("panel-title"),
  tagline: document.getElementById("panel-tagline"),
  count: document.getElementById("pill-count"),
  next: document.getElementById("pill-next"),
  clock: document.getElementById("clock"),
  toasts: document.getElementById("toasts"),
  reload: document.getElementById("reload"),
  openSettings: document.getElementById("open-settings"),
};

function scheduleHint(id) {
  if (id === "cycle") return "填的时刻顺延到最近的 :00 / :30 推送";
  return `每天 ${state.dailyAt} 之后的第一次触发`;
}

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function toast(message, kind = "info") {
  const node = document.createElement("div");
  node.className = `toast toast-${kind}`;
  node.textContent = message;
  el.toasts.append(node);
  setTimeout(() => {
    node.classList.add("toast-out");
    setTimeout(() => node.remove(), 260);
  }, 4200);
}

function scriptById(id) {
  return state.scripts.find((s) => s.id === id);
}

function accentClass(id) {
  return `accent-${id}`;
}

function navButton(item, cls, iconCls, labelCls) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `${cls} ${accentClass(item.id)}`;
  button.dataset.id = item.id;
  button.innerHTML = `<span class="${iconCls}">${item.icon}</span><span class="${labelCls}">${item.name}</span>`;
  button.addEventListener("click", () => navigate(item.id));
  return button;
}

function buildNav() {
  el.nav.replaceChildren(
    ...state.scripts.map((item) => {
      const button = navButton(item, "nav-item", "nav-icon", "nav-label");
      button.insertAdjacentHTML("beforeend", '<span class="nav-dot" hidden></span>');
      return button;
    })
  );

  el.tabbar.replaceChildren(
    ...state.scripts.map((item) => navButton(item, "tab-item", "tab-icon", "tab-label")),
    navButton({ id: SETTINGS, icon: "⚙️", name: "设置" }, "tab-item", "tab-icon", "tab-label")
  );
}

function markActive(id) {
  document.querySelectorAll(".nav-item, .tab-item").forEach((node) => {
    node.classList.toggle("is-active", node.dataset.id === id);
  });
  el.openSettings.classList.toggle("is-active", id === SETTINGS);
}

function webhookNotice() {
  if (state.webhookConfigured) return "";
  return `
    <div class="notice">
      <span>还没有配置推送地址，任务保存后不会被送达。</span>
      <button class="link-btn" type="button" id="goto-settings">前往设置</button>
    </div>`;
}

function panelMarkup(item) {
  const format = item.format.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  return `
    <form class="panel ${accentClass(item.id)}" id="form" autocomplete="off">
      ${webhookNotice()}

      <section class="card">
        <div class="card-head card-head-row">
          <div>
            <h2>任务列表</h2>
            <p>一行（88vip 为两行）一条任务，保存时会整体替换原有内容。</p>
          </div>
          <button class="ghost-btn" type="button" id="insert-example">填入示例</button>
        </div>

        <details class="format">
          <summary>格式说明</summary>
          <ol class="format-list">${format}</ol>
          <pre class="format-example">${escapeHtml(item.example)}</pre>
        </details>

        <textarea
          class="input textarea"
          name="text"
          rows="10"
          spellcheck="false"
          placeholder="${escapeHtml(item.example)}"></textarea>
      </section>

      <div class="actions">
        <button class="btn btn-primary" type="submit" id="save">保存</button>
        <button class="btn btn-ghost" type="button" id="execute">立即执行</button>
        <span class="actions-hint" id="hint"></span>
      </div>

      <section class="card card-log">
        <div class="card-head"><h2>执行结果</h2></div>
        <div class="log" id="log"><span class="log-empty">还没有执行记录。</span></div>
      </section>
    </form>`;
}

function settingsMarkup() {
  const hints = [
    "企业微信群 → 右上角 … → 群机器人 → 添加，复制 Webhook 地址。",
    "这里配置的地址对所有提醒同时生效，任务页不再单独填写。",
    "修改后点保存，下一次定时检查就会推送到新地址。",
  ]
    .map((line) => `<li>${escapeHtml(line)}</li>`)
    .join("");

  const dailyHints = [
    "倒计时 / 正计时 / 生日提醒每天推一次，这里定的是那一天的推送时刻。",
    "填 4 位 HHMM 北京时间，例如 <code>0930</code> 表示 9 点半。",
    "后台只需要一条 Cron（<code>*/30 * * * *</code>），推送只落在每小时的 00 分和 30 分。",
    "填的分钟不在格上就顺延到下一格，例如 <code>0929</code> 实际在 09:30 推、<code>0831</code> 实际在 09:00 推。",
    "留空保存即恢复默认的 1000。88vip 不受这里影响，它按任务里各自填的时刻推。",
  ]
    .map((line) => `<li>${line}</li>`)
    .join("");

  return `
    <div class="panel accent-settings" id="settings-form">
      ${webhookNotice()}

      <section class="card">
        <div class="card-head">
          <h2>企业微信推送地址</h2>
          <p>全局唯一配置，所有提醒共用这一个 Webhook。</p>
        </div>
        <label class="field">
          <span class="field-label">Webhook URL</span>
          <input
            class="input"
            id="webhook"
            type="url"
            spellcheck="false"
            placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..." />
        </label>

        <details class="format" open>
          <summary>说明</summary>
          <ol class="format-list">${hints}</ol>
        </details>
      </section>

      <section class="card">
        <div class="card-head">
          <h2>每日推送时间</h2>
          <p>实际推送时刻：<b id="daily-at">${escapeHtml(state.dailyAt)}</b></p>
        </div>
        <label class="field">
          <span class="field-label">HHMM（北京时间）</span>
          <input
            class="input"
            id="daily-time"
            type="text"
            inputmode="numeric"
            spellcheck="false"
            maxlength="4"
            placeholder="1000" />
        </label>

        <details class="format" open>
          <summary>说明</summary>
          <ol class="format-list">${dailyHints}</ol>
        </details>
      </section>

      <div class="actions">
        <button class="btn btn-primary" type="button" id="save-settings">保存</button>
        <span class="actions-hint" id="hint"></span>
      </div>
    </div>`;
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]
  );
}

async function loadDraft(id) {
  if (state.drafts.has(id)) return state.drafts.get(id);
  const data = await api(`/api/tasks?id=${encodeURIComponent(id)}`);
  const draft = { text: data.text, taskCount: data.taskCount };
  state.drafts.set(id, draft);
  return draft;
}

async function refreshSettings() {
  const data = await api("/api/settings");
  state.webhook = data.webhook;
  state.webhookConfigured = data.configured;
  state.dailyTime = data.dailyTime;
  state.dailyAt = data.dailyAt;
}

function appendLog(entry) {
  const log = el.panel.querySelector("#log");
  if (!log) return;
  log.querySelector(".log-empty")?.remove();
  const node = document.createElement("div");
  node.className = `log-row log-${entry.kind}`;
  node.innerHTML = `
    <span class="log-time">${entry.at}</span>
    <span class="log-body">${escapeHtml(entry.text)}</span>`;
  log.prepend(node);
}

function wireNotice() {
  document.getElementById("goto-settings")?.addEventListener("click", () => navigate(SETTINGS));
}

function setTopbar(title, tagline, count, next) {
  el.title.textContent = title;
  el.tagline.textContent = tagline;
  el.count.textContent = count;
  el.next.textContent = next;
}

async function selectSettings() {
  ++renderSeq;
  state.active = SETTINGS;
  markActive(SETTINGS);
  document.body.dataset.active = SETTINGS;
  setTopbar(
    "⚙️ 设置",
    "全局推送地址，所有提醒共用",
    state.webhookConfigured ? "已配置" : "未配置",
    "企业微信 Webhook"
  );

  el.panel.innerHTML = settingsMarkup();
  wireNotice();

  const root = el.panel;
  const input = root.querySelector("#webhook");
  const dailyInput = root.querySelector("#daily-time");
  const dailyAt = root.querySelector("#daily-at");
  const hint = root.querySelector("#hint");
  input.value = state.webhook;
  dailyInput.value = state.dailyTime;

  const dirty = () =>
    input.value.trim() !== state.webhook || dailyInput.value.trim() !== state.dailyTime;
  const syncHint = () => {
    hint.textContent = dirty() ? "有未保存的修改" : "";
    hint.classList.toggle("is-dirty", dirty());
  };
  input.addEventListener("input", syncHint);
  dailyInput.addEventListener("input", syncHint);

  root.querySelector("#save-settings").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await api("/api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ webhook: input.value, dailyTime: dailyInput.value }),
      });
      state.webhook = result.webhook;
      state.webhookConfigured = true;
      state.dailyTime = result.dailyTime;
      state.dailyAt = result.dailyAt;
      input.value = result.webhook;
      dailyInput.value = result.dailyTime;
      dailyAt.textContent = result.dailyAt;
      root.querySelector("#settings-form .notice")?.remove();
      syncHint();
      el.count.textContent = "已配置";
      toast(`已保存，每天 ${result.dailyAt} 推送`, "success");
    } catch (error) {
      toast(`保存失败：${error.message}`, "error");
    } finally {
      button.disabled = false;
    }
  });
}

let renderSeq = 0;

async function selectScript(id) {
  const item = scriptById(id);
  if (!item) return;

  const seq = ++renderSeq;
  state.active = id;
  markActive(id);
  document.body.dataset.active = id;
  setTopbar(`${item.icon} ${item.name}`, item.tagline, "载入中…", scheduleHint(id));

  el.panel.innerHTML = panelMarkup(item);
  wireNotice();

  // 先抓住本面板的元素引用：await 期间用户可能已经切走，el.panel 会被换掉。
  const form = el.panel.querySelector("#form");
  const textarea = el.panel.querySelector('[name="text"]');
  const hint = el.panel.querySelector("#hint");
  const saveButton = el.panel.querySelector("#save");

  let draft;
  try {
    draft = await loadDraft(id);
  } catch (error) {
    toast(String(error.message ?? error), "error");
    draft = { text: "", taskCount: 0 };
  }
  if (seq !== renderSeq) return;

  textarea.value = draft.text;
  el.count.textContent = `${draft.taskCount} 条任务`;

  const syncHint = () => {
    const dirty = textarea.value.trim() !== draft.text;
    hint.textContent = dirty ? "有未保存的修改" : "";
    hint.classList.toggle("is-dirty", dirty);
  };
  textarea.addEventListener("input", syncHint);

  el.panel.querySelector("#insert-example").addEventListener("click", () => {
    textarea.value = item.example;
    textarea.focus();
    syncHint();
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    saveButton.disabled = true;
    try {
      const result = await api("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, text: textarea.value }),
      });
      const saved = { text: result.text, taskCount: result.taskCount };
      state.drafts.set(id, saved);
      textarea.value = saved.text;
      el.count.textContent = `${saved.taskCount} 条任务`;
      hint.textContent = "";
      hint.classList.remove("is-dirty");
      appendLog({ kind: "ok", at: beijingTime(), text: `保存成功，共 ${saved.taskCount} 条任务` });
      toast(`${item.name}：已保存 ${saved.taskCount} 条任务`, "success");
    } catch (error) {
      appendLog({ kind: "err", at: beijingTime(), text: `保存失败：${error.message}` });
      toast(`保存失败：${error.message}`, "error");
    } finally {
      saveButton.disabled = false;
    }
  });

  el.panel.querySelector("#execute").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (!window.confirm(`立即执行「${item.name}」？命中的任务会真实推送到企业微信群，且不受定时去重限制。`)) return;
    button.disabled = true;
    try {
      const result = await api("/api/execute", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const kind = result.sent > 0 ? "ok" : "warn";
      appendLog({ kind, at: beijingTime(), text: `${result.message}` });
      toast(result.message, result.sent > 0 ? "success" : "info");
    } catch (error) {
      appendLog({ kind: "err", at: beijingTime(), text: `执行失败：${error.message}` });
      toast(`执行失败：${error.message}`, "error");
    } finally {
      button.disabled = false;
    }
  });
}

function select(id) {
  return id === SETTINGS ? selectSettings() : selectScript(id);
}

function isRoute(id) {
  return id === SETTINGS || Boolean(scriptById(id));
}

function routeFromHash() {
  const id = decodeURIComponent(location.hash.slice(1));
  return isRoute(id) ? id : "";
}

// 地址里带上 #页签，手机刷新或收藏能回到当前页，浏览器前进后退也能切页。
function navigate(id) {
  const target = isRoute(id) ? id : state.scripts[0]?.id;
  if (!target || target === state.active) return;
  if (location.hash !== `#${target}`) {
    location.hash = target;
    return;
  }
  void select(target);
}

addEventListener("hashchange", () => {
  const id = routeFromHash();
  if (id) void select(id);
});

function tickClock() {
  el.clock.textContent = `${beijingTime()} 北京时间`;
}

function beijingTime() {
  return new Date().toLocaleTimeString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
}

let clockTimer = 0;

async function boot() {
  const meta = await api("/api/meta");
  state.scripts = meta.scripts;
  await refreshSettings();
  buildNav();
  tickClock();
  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 1000);

  const initial = routeFromHash() || state.scripts[0].id;
  if (location.hash === `#${initial}`) await select(initial);
  else location.hash = initial;
}

function showBootError(error) {
  el.title.textContent = "无法连接后端";
  el.panel.innerHTML = `
    <div class="panel">
      <section class="card">
        <div class="card-head">
          <h2>加载失败</h2>
          <p>${escapeHtml(error?.message ?? String(error))}</p>
        </div>
        <div class="actions">
          <button class="btn btn-primary" type="button" id="retry-boot">重试</button>
        </div>
      </section>
    </div>`;
  document.getElementById("retry-boot")?.addEventListener("click", () => start());
}

function start() {
  return boot().catch(showBootError);
}

el.reload.addEventListener("click", () => {
  state.drafts.clear();
  refreshSettings()
    .then(() => select(state.active ?? state.scripts[0]?.id))
    .catch((error) => toast(String(error.message ?? error), "error"));
});

el.openSettings.addEventListener("click", () => navigate(SETTINGS));

start();
