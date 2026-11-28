let currentSession = null;
let sessionsList = [];
let activePollTimer = null;
let isPollingInFlight = false;
let pollGeneration = 0;
let defaultLocalWorkdir = "";
let localMachineInfo = null;

async function fetchWithRetry(url, options = {}, maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fetch(url, options);
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function fetchLocalMachineInfo() {
  try {
    const res = await fetch("/api/local/info");
    if (res.ok) {
      localMachineInfo = await res.json();
      defaultLocalWorkdir = localMachineInfo.default_workdir || "";
    }
  } catch (err) {
    console.warn("Não foi possível carregar informações da máquina local:", err);
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  initSessionSortSelect();
  await fetchLocalMachineInfo();
  const hasKey = await checkApiKeyStatus();
  await loadSessionsList();

  if (sessionsList.length > 0) {
    await selectSession(sessionsList[0].id);
  } else {
    await createNewSession();
  }

  if (hasKey) {
    syncCloudSessions(true);
  }

  const promptEl = document.getElementById("promptInput");
  promptEl.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      sendPrompt();
    }
  });

  const titleEl = document.getElementById("sessionTitleInput");
  titleEl.addEventListener("change", () => {
    saveSessionSettings();
  });

  const prevInput = document.getElementById("prevInteractionIdInput");
  prevInput.addEventListener("input", updateHeaderAndComposerBadges);

  const envInput = document.getElementById("environmentIdInput");
  envInput.addEventListener("input", updateHeaderAndComposerBadges);

  const localWorkdirEl = document.getElementById("localWorkdirInput");
  if (localWorkdirEl) {
    localWorkdirEl.addEventListener("input", () => {
      const compEl = document.getElementById("composerLocalWorkdirInput");
      if (compEl) compEl.value = localWorkdirEl.value;
      updateHeaderAndComposerBadges();
    });
  }
});

async function checkApiKeyStatus() {
  try {
    const res = await fetch("/api/settings");
    const data = await res.json();
    const statusText = document.getElementById("apiKeyStatusText");
    if (data.has_api_key) {
      statusText.textContent = `Key (${data.masked_key})`;
      return true;
    } else {
      statusText.textContent = "API Key (Proxy/Auto)";
      return false;
    }
  } catch (err) {
    console.error("Erro ao verificar status da API Key:", err);
    return false;
  }
}

async function syncCloudSessions(silent = false) {
  const btn = document.getElementById("syncCloudBtn");
  const btnText = document.getElementById("syncCloudBtnText");
  if (btn) btn.disabled = true;
  if (btnText) btnText.textContent = "Sincronizando...";
  try {
    const res = await fetch("/api/sessions/sync", { method: "POST" });
    const data = await res.json();
    if (!res.ok) {
      if (!silent) {
        alert("Erro ao sincronizar com a Gemini Files API: " + (data.detail || res.statusText));
      }
      return;
    }
    sessionsList = data.sessions || [];
    renderSessionsSidebar();
    if (currentSession && (data.pulled > 0 || data.updated > 0)) {
      await selectSession(currentSession.id);
    }
    if (!silent) {
      alert(
        `☁️ Sincronização na Nuvem (Gemini Files API) concluída!\n\n` +
        `• Novas sessões baixadas: ${data.pulled || 0}\n` +
        `• Sessões atualizadas da nuvem: ${data.updated || 0}\n` +
        `• Sessões locais enviadas/atualizadas na nuvem: ${data.pushed || 0}\n` +
        `• Ponteiros com TTL de 48h renovado: ${data.renewed_ttl || 0}`
      );
    }
  } catch (err) {
    if (!silent) {
      alert("Erro de rede ao sincronizar sessões: " + err.message);
    }
  } finally {
    if (btn) btn.disabled = false;
    if (btnText) btnText.textContent = "Sincronizar Nuvem (Files API)";
  }
}

const SESSION_SORT_STORAGE_KEY = "antigravity_session_sort";

function getSessionSortOrder() {
  const el = document.getElementById("sessionSortSelect");
  const fromEl = el ? el.value : "";
  if (fromEl) return fromEl;
  try {
    return localStorage.getItem(SESSION_SORT_STORAGE_KEY) || "last_interaction_desc";
  } catch (e) {
    return "last_interaction_desc";
  }
}

function initSessionSortSelect() {
  const el = document.getElementById("sessionSortSelect");
  if (!el) return;
  try {
    const saved = localStorage.getItem(SESSION_SORT_STORAGE_KEY);
    if (saved && Array.from(el.options).some((opt) => opt.value === saved)) {
      el.value = saved;
    }
  } catch (e) {}
}

function changeSessionSortOrder() {
  const order = getSessionSortOrder();
  try {
    localStorage.setItem(SESSION_SORT_STORAGE_KEY, order);
  } catch (e) {}
  renderSessionsSidebar();
}

function _parseSessionDateMs(isoStr) {
  if (!isoStr || typeof isoStr !== "string") return 0;
  const raw = isoStr.trim();
  if (!raw) return 0;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T") + (raw.endsWith("Z") ? "" : "Z");
  const ms = Date.parse(normalized);
  return isNaN(ms) ? 0 : ms;
}

function getSortedSessions(list) {
  const order = getSessionSortOrder();
  const copy = [...(list || [])];
  copy.sort((a, b) => {
    const aLast = _parseSessionDateMs(a.last_prompt_at || a.updated_at || a.created_at);
    const bLast = _parseSessionDateMs(b.last_prompt_at || b.updated_at || b.created_at);
    if (order === "updated_desc") {
      return _parseSessionDateMs(b.updated_at || b.created_at) - _parseSessionDateMs(a.updated_at || a.created_at);
    }
    if (order === "created_desc") {
      return _parseSessionDateMs(b.created_at || b.updated_at) - _parseSessionDateMs(a.created_at || a.updated_at);
    }
    if (order === "created_asc") {
      return _parseSessionDateMs(a.created_at || a.updated_at) - _parseSessionDateMs(b.created_at || b.updated_at);
    }
    if (order === "title_asc") {
      const cmp = (a.title || "").localeCompare(b.title || "", "pt-BR", { sensitivity: "base" });
      return cmp !== 0 ? cmp : bLast - aLast;
    }
    if (order === "turns_desc") {
      const diff = (b.turn_count || 0) - (a.turn_count || 0);
      return diff !== 0 ? diff : bLast - aLast;
    }
    // Default: last_interaction_desc
    return bLast - aLast;
  });
  return copy;
}

async function loadSessionsList() {
  try {
    const sortOrder = encodeURIComponent(getSessionSortOrder());
    const res = await fetch(`/api/sessions?sort=${sortOrder}`);
    const data = await res.json();
    sessionsList = data.sessions || [];
    renderSessionsSidebar();
  } catch (err) {
    console.error("Erro ao listar sessões:", err);
  }
}

function formatDateTimePtBr(isoStr) {
  if (!isoStr || typeof isoStr !== "string") return "";
  const raw = isoStr.trim();
  if (!raw) return "";
  try {
    const normalized = raw.includes("T") ? raw : raw.replace(" ", "T") + (raw.endsWith("Z") ? "" : "Z");
    const dt = new Date(normalized);
    if (isNaN(dt.getTime())) return raw;
    return dt.toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch (e) {
    return raw;
  }
}

function formatShortDateTimePtBr(isoStr) {
  if (!isoStr || typeof isoStr !== "string") return "";
  const raw = isoStr.trim();
  if (!raw) return "";
  try {
    const normalized = raw.includes("T") ? raw : raw.replace(" ", "T") + (raw.endsWith("Z") ? "" : "Z");
    const dt = new Date(normalized);
    if (isNaN(dt.getTime())) return raw;
    return dt.toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch (e) {
    return raw;
  }
}

function renderSessionsSidebar() {
  const container = document.getElementById("sessionsList");
  const sortedSessions = getSortedSessions(sessionsList);
  if (!sortedSessions.length) {
    container.innerHTML = `
      <div class="p-3 text-xs text-gray-500 text-center">
        Nenhuma sessão salva ainda.
      </div>
    `;
    return;
  }

  container.innerHTML = sortedSessions
    .map((s) => {
      const isSelected = currentSession && currentSession.id === s.id;
      const isLocal = (s.execution_mode || "remote") === "local" || (s.environment_id || "").startsWith("local:");
      const modeBadge = isLocal
        ? `<span class="text-[10px] font-mono text-emerald-300 bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5 rounded">💻 Local</span>`
        : s.environment_id
        ? `<span class="text-[10px] font-mono text-purple-300 bg-purple-500/10 px-1.5 py-0.5 rounded">${escapeHtml(s.environment_id.slice(0, 12))}</span>`
        : `<span class="text-[10px] font-mono text-blue-300 bg-blue-500/10 px-1.5 py-0.5 rounded">☁️ Remoto</span>`;
      const lastPromptStr = formatShortDateTimePtBr(s.last_prompt_at || s.updated_at || s.created_at || "");
      const lockIcon = s.title_locked_by_user
        ? `<span class="text-[10px] text-amber-300 shrink-0" title="Nome definido pelo usuário (travado contra alterações do agente)">🔒</span>`
        : `<span class="text-[10px] text-blue-300/70 shrink-0" title="Nome criado e atualizado automaticamente pelo agente">🤖</span>`;
      return `
        <div
          onclick="selectSession(${escapeJsAttr(s.id)})"
          class="group flex items-center justify-between px-2.5 py-2 rounded-lg cursor-pointer transition text-xs ${
            isSelected
              ? "bg-blue-600/20 border border-blue-500/40 text-white"
              : "hover:bg-studio-card text-gray-300 border border-transparent"
          }"
        >
          <div class="min-w-0 flex-1 pr-2">
            <div class="font-medium truncate flex items-center gap-1" title="${escapeHtml(s.title || "Sem título")}">
              ${lockIcon}
              <span class="truncate">${escapeHtml(s.title || "Sem título")}</span>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 mt-1 text-[10px] text-gray-400">
              <span>${s.turn_count || 0} turnos</span>
              ${modeBadge}
            </div>
            ${
              lastPromptStr
                ? `<div class="mt-0.5 text-[10px] text-gray-500 font-mono truncate" title="Data e hora do último prompt">🕒 ${escapeHtml(lastPromptStr)}</div>`
                : ""
            }
          </div>
          <div class="flex items-center gap-0.5 shrink-0">
            <button
              onclick="event.stopPropagation(); renameSessionById(${escapeJsAttr(s.id)})"
              class="opacity-0 group-hover:opacity-100 text-gray-400 hover:text-blue-300 px-1 transition"
              title="Renomear sessão (trava o nome para o agente não alterar)"
            >
              ✏️
            </button>
            <button
              onclick="event.stopPropagation(); removeSession(${escapeJsAttr(s.id)})"
              class="opacity-0 group-hover:opacity-100 text-gray-500 hover:text-red-400 px-1 transition"
              title="Excluir sessão"
            >
              ✕
            </button>
          </div>
        </div>
      `;
    })
    .join("");
}

async function renameSessionById(sessionId) {
  const target = sessionsList.find((s) => s.id === sessionId) || (currentSession && currentSession.id === sessionId ? currentSession : null);
  const currentTitle = target ? (target.title || "") : "";
  const nextTitle = prompt(
    "Digite o novo nome para esta sessão (ao definir manualmente, o agente não alterará mais o nome):",
    currentTitle
  );
  if (nextTitle === null) return;
  const cleaned = nextTitle.trim();
  if (!cleaned) return;
  try {
    const res = await fetch(`/api/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: cleaned,
        title_locked_by_user: true,
      }),
    });
    if (res.ok) {
      const updated = await res.json();
      if (currentSession && currentSession.id === sessionId) {
        currentSession = updated;
        syncInputsFromSession();
      }
      await loadSessionsList();
    }
  } catch (err) {
    alert("Erro ao renomear sessão: " + err.message);
  }
}

async function toggleSessionTitleLock() {
  if (!currentSession) return;
  const nextLocked = !Boolean(currentSession.title_locked_by_user);
  try {
    const res = await fetch(`/api/sessions/${currentSession.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: document.getElementById("sessionTitleInput").value.trim() || currentSession.title,
        title_locked_by_user: nextLocked,
      }),
    });
    if (res.ok) {
      currentSession = await res.json();
      syncInputsFromSession();
      await loadSessionsList();
    }
  } catch (err) {
    console.error("Erro ao alternar trava de título:", err);
  }
}

async function createNewSession() {
  const currentExecMode = currentSession ? (currentSession.execution_mode || "remote") : "remote";
  const currentLocalDir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || "";
  try {
    const res = await fetch("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Nova Conversa Antigravity",
        mode: "agent",
        execution_mode: currentExecMode,
        local_workdir: currentLocalDir,
        agent_name: "antigravity-preview-09-2026",
        model_name: "gemini-4-argon",
      }),
    });
    const session = await res.json();
    await loadSessionsList();
    await selectSession(session.id);
  } catch (err) {
    alert("Erro ao criar sessão: " + err.message);
  }
}

async function selectSession(sessionId) {
  stopPolling();
  try {
    const res = await fetch(`/api/sessions/${sessionId}`);
    if (!res.ok) return;
    currentSession = await res.json();
    syncInputsFromSession();
    renderSessionsSidebar();
    renderChatTurns();

    // Se o último turno estiver in_progress, inicia polling automático
    const turns = currentSession.turns || [];
    if (turns.length > 0 && turns[turns.length - 1].status === "in_progress") {
      startPollingTurn(currentSession.id, turns[turns.length - 1].interaction_id);
    }
  } catch (err) {
    console.error("Erro ao selecionar sessão:", err);
  }
}

async function removeSession(sessionId) {
  if (!confirm("Deseja realmente excluir esta sessão do histórico local?")) return;
  await fetch(`/api/sessions/${sessionId}`, { method: "DELETE" });
  await loadSessionsList();
  if (currentSession && currentSession.id === sessionId) {
    if (sessionsList.length > 0) {
      await selectSession(sessionsList[0].id);
    } else {
      await createNewSession();
    }
  }
}

function syncInputsFromSession() {
  if (!currentSession) return;
  document.getElementById("sessionTitleInput").value = currentSession.title || "";
  const lockBtn = document.getElementById("sessionTitleLockBtn");
  if (lockBtn) {
    if (currentSession.title_locked_by_user) {
      lockBtn.textContent = "🔒";
      lockBtn.className = "text-xs px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-300 hover:bg-amber-500/25 transition";
      lockBtn.title = "🔒 Nome definido pelo usuário (o agente não alterará). Clique para liberar ao agente.";
    } else {
      lockBtn.textContent = "🤖";
      lockBtn.className = "text-xs px-1.5 py-0.5 rounded bg-studio-card border border-studio-border text-blue-300 hover:text-white transition";
      lockBtn.title = "🤖 Nome criado/atualizado automaticamente pelo agente. Clique para fixar o nome atual.";
    }
  }
  document.getElementById("agentSelect").value =
    currentSession.agent_name || "antigravity-preview-09-2026";
  document.getElementById("modelSelect").value =
    currentSession.model_name || "gemini-4-argon";
  document.getElementById("prevInteractionIdInput").value =
    currentSession.last_interaction_id || "";
  document.getElementById("environmentIdInput").value =
    currentSession.environment_id || "";
  document.getElementById("maxTokensInput").value =
    currentSession.max_total_tokens || 0;
  document.getElementById("sysInstructionInput").value =
    currentSession.system_instruction || "";

  const workdirVal = currentSession.local_workdir || defaultLocalWorkdir || "";
  const localWorkdirEl = document.getElementById("localWorkdirInput");
  const compWorkdirEl = document.getElementById("composerLocalWorkdirInput");
  if (localWorkdirEl) localWorkdirEl.value = workdirVal;
  if (compWorkdirEl) compWorkdirEl.value = workdirVal;

  updateExecutionModeUI(currentSession.execution_mode || "remote");
  updateModeUI(currentSession.mode || "agent");
  renderSourcesList();
  renderUploadedFilesList();
  updateHeaderAndComposerBadges();
}

function setExecutionMode(execMode) {
  updateExecutionModeUI(execMode);
  saveSessionSettings(null, execMode);
}

function syncLocalWorkdirFromComposer(val) {
  const localWorkdirEl = document.getElementById("localWorkdirInput");
  if (localWorkdirEl) {
    localWorkdirEl.value = val;
  }
  saveSessionSettings();
}

function useDefaultLocalWorkdir() {
  const dir = defaultLocalWorkdir || ".";
  const localWorkdirEl = document.getElementById("localWorkdirInput");
  const compWorkdirEl = document.getElementById("composerLocalWorkdirInput");
  if (localWorkdirEl) localWorkdirEl.value = dir;
  if (compWorkdirEl) compWorkdirEl.value = dir;
  saveSessionSettings();
}

function updateExecutionModeUI(execMode) {
  const norm = execMode === "local" ? "local" : "remote";
  if (currentSession) {
    currentSession.execution_mode = norm;
  }

  const remoteBtn = document.getElementById("execModeRemoteBtn");
  const localBtn = document.getElementById("execModeLocalBtn");
  const compRemoteBtn = document.getElementById("composerExecRemoteBtn");
  const compLocalBtn = document.getElementById("composerExecLocalBtn");
  const descEl = document.getElementById("execModeDescription");
  const localGroup = document.getElementById("localMachineConfigGroup");
  const compLocalBar = document.getElementById("composerLocalBar");
  const engineBadge = document.getElementById("sidebarEngineBadge");

  if (norm === "local") {
    if (localBtn) {
      localBtn.className =
        "py-2 px-2 rounded-md font-semibold text-[11px] transition bg-emerald-600/30 text-emerald-200 border border-emerald-500/50 shadow";
    }
    if (remoteBtn) {
      remoteBtn.className =
        "py-2 px-2 rounded-md font-semibold text-[11px] transition text-gray-400 hover:text-white border border-transparent";
    }
    if (compLocalBtn) {
      compLocalBtn.className =
        "px-2.5 py-1 rounded-md text-[11px] font-semibold transition bg-emerald-600/30 text-emerald-200 border border-emerald-500/50";
    }
    if (compRemoteBtn) {
      compRemoteBtn.className =
        "px-2.5 py-1 rounded-md text-[11px] font-semibold transition text-gray-400 hover:text-white border border-transparent";
    }
    if (descEl) {
      descEl.textContent =
        "Executa comandos diretamente no seu terminal/OS local e cria/lê/edita arquivos diretamente na pasta do seu projeto com todas as Supported Tools.";
    }
    if (localGroup) localGroup.classList.remove("hidden");
    if (compLocalBar) {
      compLocalBar.classList.remove("hidden");
      compLocalBar.classList.add("flex");
    }
    if (engineBadge) {
      engineBadge.textContent = "💻 Máquina Local";
      engineBadge.className = "text-[11px] px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-200 border border-emerald-500/40";
    }
  } else {
    if (remoteBtn) {
      remoteBtn.className =
        "py-2 px-2 rounded-md font-semibold text-[11px] transition bg-blue-600/25 text-blue-200 border border-blue-500/40 shadow";
    }
    if (localBtn) {
      localBtn.className =
        "py-2 px-2 rounded-md font-semibold text-[11px] transition text-gray-400 hover:text-white border border-transparent";
    }
    if (compRemoteBtn) {
      compRemoteBtn.className =
        "px-2.5 py-1 rounded-md text-[11px] font-semibold transition bg-blue-600/25 text-blue-200 border border-blue-500/40";
    }
    if (compLocalBtn) {
      compLocalBtn.className =
        "px-2.5 py-1 rounded-md text-[11px] font-semibold transition text-gray-400 hover:text-white border border-transparent";
    }
    if (descEl) {
      descEl.textContent =
        "Executa em container Linux isolado nos servidores do Google via Interactions API.";
    }
    if (localGroup) localGroup.classList.add("hidden");
    if (compLocalBar) {
      compLocalBar.classList.add("hidden");
      compLocalBar.classList.remove("flex");
    }
    if (engineBadge) {
      engineBadge.textContent = "Interactions API";
      engineBadge.className = "text-[11px] px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30";
    }
  }

  updateHeaderAndComposerBadges();
}

function setMode(mode) {
  updateModeUI(mode);
  saveSessionSettings(mode);
}

function updateModeUI(mode) {
  const agentBtn = document.getElementById("modeAgentBtn");
  const modelBtn = document.getElementById("modeModelBtn");
  const agentGroup = document.getElementById("agentConfigGroup");
  const envGroup = document.getElementById("envConfigGroup");
  const sourcesGroup = document.getElementById("sourcesConfigGroup");
  const budgetGroup = document.getElementById("budgetConfigGroup");
  const sysGroup = document.getElementById("sysInstructionGroup");
  const modelLabel = document.getElementById("modelSelectLabel");
  const isLocal = currentSession && currentSession.execution_mode === "local";

  if (mode === "agent") {
    agentBtn.className =
      "py-1.5 rounded-md font-medium transition bg-studio-card text-blue-300 border border-studio-border";
    modelBtn.className =
      "py-1.5 rounded-md font-medium transition text-gray-400 hover:text-white";
    agentGroup.classList.remove("hidden");
    if (isLocal) {
      envGroup.classList.add("hidden");
      if (sourcesGroup) sourcesGroup.classList.add("hidden");
      sysGroup.classList.remove("hidden");
    } else {
      envGroup.classList.remove("hidden");
      if (sourcesGroup) sourcesGroup.classList.remove("hidden");
      sysGroup.classList.add("hidden");
    }
    budgetGroup.classList.remove("hidden");
    modelLabel.textContent = "Modelo Subjacente (agent_config.model)";
  } else {
    modelBtn.className =
      "py-1.5 rounded-md font-medium transition bg-studio-card text-blue-300 border border-studio-border";
    agentBtn.className =
      "py-1.5 rounded-md font-medium transition text-gray-400 hover:text-white";
    agentGroup.classList.add("hidden");
    envGroup.classList.add("hidden");
    if (sourcesGroup) sourcesGroup.classList.add("hidden");
    budgetGroup.classList.add("hidden");
    sysGroup.classList.remove("hidden");
    modelLabel.textContent = "Modelo Gemini (model)";
  }
  if (currentSession) currentSession.mode = mode;
  updateHeaderAndComposerBadges();
}

function updateHeaderAndComposerBadges() {
  const prevId = document.getElementById("prevInteractionIdInput").value.trim();
  const envId = document.getElementById("environmentIdInput").value.trim();
  const mode = currentSession ? currentSession.mode : "agent";
  const execMode = currentSession ? (currentSession.execution_mode || "remote") : "remote";
  const localDir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || ".";

  const headerPrev = document.getElementById("headerPrevId");
  const headerEnv = document.getElementById("headerEnvId");
  const composerPrev = document.getElementById("composerPrevBadge");
  const composerEnv = document.getElementById("composerEnvBadge");
  const chainDot = document.getElementById("chainDot");

  if (prevId) {
    headerPrev.textContent = prevId;
    composerPrev.textContent = `previous_interaction_id: ${prevId.slice(0, 22)}${prevId.length > 22 ? "..." : ""}`;
    chainDot.className = "w-2 h-2 rounded-full bg-emerald-400";
  } else {
    headerPrev.textContent = "Nenhum (1º turno)";
    composerPrev.textContent = "previous_interaction_id: Nenhum (1º Turno)";
    chainDot.className = "w-2 h-2 rounded-full bg-gray-500";
  }

  if (execMode === "local") {
    const shortDir = localDir.length > 28 ? "..." + localDir.slice(-26) : localDir;
    headerEnv.textContent = `local:${shortDir}`;
    composerEnv.textContent = `💻 local: ${shortDir}`;
    composerEnv.className = "px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono text-[11px]";
    composerEnv.classList.remove("hidden");
  } else if (mode === "agent") {
    const cleanEnv = envId.startsWith("local:") ? "" : envId;
    headerEnv.textContent = cleanEnv ? cleanEnv : "remote (novo)";
    composerEnv.textContent = `environment: ${cleanEnv ? cleanEnv : "remote"}`;
    composerEnv.className = "px-2 py-0.5 rounded bg-purple-500/15 text-purple-300 border border-purple-500/30 font-mono text-[11px]";
    composerEnv.classList.remove("hidden");
  } else {
    headerEnv.textContent = "N/A (Modo Model)";
    composerEnv.classList.add("hidden");
  }
}

async function saveSessionSettings(overrideMode = null, overrideExecMode = null) {
  if (!currentSession) return;
  const execMode = overrideExecMode || currentSession.execution_mode || "remote";
  const localWorkdir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || "";
  let envVal = document.getElementById("environmentIdInput").value.trim();
  if (execMode === "local") {
    envVal = localWorkdir ? `local:${localWorkdir}` : "";
  } else if (envVal.startsWith("local:")) {
    envVal = "";
  }

  const payload = {
    title: document.getElementById("sessionTitleInput").value.trim() || "Conversa Antigravity",
    mode: overrideMode || currentSession.mode || "agent",
    execution_mode: execMode,
    local_workdir: localWorkdir,
    agent_name: document.getElementById("agentSelect").value,
    model_name: document.getElementById("modelSelect").value,
    last_interaction_id: document.getElementById("prevInteractionIdInput").value.trim(),
    environment_id: envVal,
    max_total_tokens: parseInt(document.getElementById("maxTokensInput").value || "0", 10),
    system_instruction: document.getElementById("sysInstructionInput").value,
    sources: currentSession ? (currentSession.sources || []) : [],
    uploaded_files: currentSession ? (currentSession.uploaded_files || []) : [],
  };

  try {
    const res = await fetch(`/api/sessions/${currentSession.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      currentSession = await res.json();
      syncInputsFromSession();
      updateHeaderAndComposerBadges();
      renderChatTurns();
      await loadSessionsList();
    }
  } catch (err) {
    console.error("Erro ao salvar configurações da sessão:", err);
  }
}

async function onPrevInteractionIdChanged() {
  const prevId = document.getElementById("prevInteractionIdInput").value.trim();
  if (!prevId) {
    await saveSessionSettings();
    return;
  }
  const existingIds = new Set(((currentSession && currentSession.turns) || []).map((t) => t.interaction_id));
  if (existingIds.has(prevId)) {
    await saveSessionSettings();
    return;
  }
  await loadChainFromPrevIdInput();
}

async function loadChainFromPrevIdInput() {
  if (!currentSession) return;
  const prevId = document.getElementById("prevInteractionIdInput").value.trim();
  if (!prevId) {
    alert("Informe um previous_interaction_id (ex: v1_...) no campo para carregar a conversa anterior.");
    focusPrevIdInput();
    return;
  }

  const loadBtn = document.getElementById("loadPrevChainBtn");
  const oldBtnText = loadBtn ? loadBtn.textContent : "";
  if (loadBtn) {
    loadBtn.disabled = true;
    loadBtn.textContent = "⏳ Carregando...";
  }

  const container = document.getElementById("chatContainer");
  if (container && (!currentSession.turns || currentSession.turns.length === 0)) {
    container.innerHTML = `
      <div class="max-w-3xl mx-auto my-8 bg-studio-panel border border-blue-500/40 rounded-2xl p-6 text-xs text-blue-200 flex items-center gap-3">
        <span class="animate-spin text-base">🔄</span>
        <div>
          <div class="font-semibold text-white">Carregando conversa anterior na tela...</div>
          <div class="text-gray-400">Percorrendo a cadeia de <code>previous_interaction_id</code> a partir de <code class="text-blue-300">${escapeHtml(prevId)}</code></div>
        </div>
      </div>
    `;
  }

  try {
    const res = await fetch(`/api/sessions/${currentSession.id}/load-chain`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ interaction_id: prevId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      await saveSessionSettings();
      throw new Error(data.detail || "Não foi possível recuperar os turnos anteriores na API.");
    }
    if (data.session) {
      currentSession = data.session;
      syncInputsFromSession();
      updateHeaderAndComposerBadges();
      renderChatTurns();
      await loadSessionsList();
    }
  } catch (err) {
    renderChatTurns();
    alert("Aviso ao carregar histórico do previous_interaction_id:\n\n" + err.message);
  } finally {
    if (loadBtn) {
      loadBtn.disabled = false;
      loadBtn.textContent = oldBtnText || "🔄 Carregar na tela";
    }
  }
}

function clearPrevInteractionId() {
  document.getElementById("prevInteractionIdInput").value = "";
  saveSessionSettings();
}

function resetEnvironmentId() {
  document.getElementById("environmentIdInput").value = "";
  saveSessionSettings();
}

function setMaxTokensPreset(val) {
  document.getElementById("maxTokensInput").value = val;
  saveSessionSettings();
}

function focusPrevIdInput() {
  const el = document.getElementById("prevInteractionIdInput");
  el.focus();
  el.select();
}

function renderChatTurns() {
  const container = document.getElementById("chatContainer");
  if (!currentSession) return;

  const turns = currentSession.turns || [];
  const activePrevId = document.getElementById("prevInteractionIdInput").value.trim();
  const activeEnvId = document.getElementById("environmentIdInput").value.trim();

  if (turns.length === 0) {
    container.innerHTML = `
      <div class="max-w-3xl mx-auto my-8 bg-studio-panel border border-studio-border rounded-2xl p-6 space-y-4">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-blue-500/20 border border-blue-400/40 flex items-center justify-center text-blue-300 font-bold">
            AG
          </div>
          <div>
            <h2 class="text-base font-semibold text-white">Playground Stateful para Antigravity & Gemini</h2>
            <p class="text-xs text-gray-400">Gerenciamento completo de <code class="text-blue-300">previous_interaction_id</code> e <code class="text-purple-300">environment_id</code></p>
          </div>
        </div>

        ${
          activePrevId
            ? `
          <div class="p-3.5 rounded-xl bg-blue-500/10 border border-blue-500/30 text-xs space-y-2">
            <div class="font-semibold text-blue-300">✅ Sessão vinculada a um Interaction ID anterior!</div>
            <div class="text-gray-300">Próxima mensagem continuará a partir de: <code class="font-mono text-blue-200">${escapeHtml(activePrevId)}</code></div>
            ${activeEnvId ? `<div class="text-gray-300">Reutilizando Sandbox Linux: <code class="font-mono text-purple-200">${escapeHtml(activeEnvId)}</code></div>` : ""}
            <div class="pt-1">
              <button
                onclick="loadChainFromPrevIdInput()"
                class="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold transition"
              >
                🔄 Carregar conversa anterior na tela
              </button>
            </div>
          </div>
        `
            : `
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div class="p-3.5 rounded-xl bg-studio-card border border-studio-border space-y-1.5">
              <div class="font-semibold text-blue-300">🔗 Já tem um Interaction ID?</div>
              <p class="text-gray-400 leading-relaxed">
                Clique em <strong>"Importar / Continuar por ID"</strong> no topo para buscar todos os turnos anteriores na API usando <code>previous_interaction_id</code> ou cole o ID direto na barra lateral direita.
              </p>
              <button onclick="openImportModal()" class="mt-1 px-3 py-1.5 rounded-lg bg-blue-600/25 hover:bg-blue-600/40 text-blue-200 border border-blue-500/30 font-medium">
                Importar Conversa Agora →
              </button>
            </div>
            <div class="p-3.5 rounded-xl bg-studio-card border border-studio-border space-y-1.5">
              <div class="font-semibold text-purple-300">🐧 Como funciona o Estado aqui?</div>
              <p class="text-gray-400 leading-relaxed">
                Cada turno salva o <code>interaction_id</code> e o <code>environment_id</code> no banco SQLite local. Você pode fechar o navegador e retomar a conversa ou ramificar (Fork) de qualquer turno!
              </p>
            </div>
          </div>
        `
        }
      </div>
    `;
    return;
  }

  container.innerHTML = turns
    .map((turn, idx) => renderSingleTurnCard(turn, idx + 1))
    .join("");

  container.scrollTop = container.scrollHeight;
}

function renderSingleTurnCard(turn, turnNumber) {
  const status = turn.status || "completed";
  const statusColors = {
    completed: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
    in_progress: "bg-amber-500/15 text-amber-300 border-amber-500/30 animate-pulse",
    incomplete: "bg-orange-500/15 text-orange-300 border-orange-500/30",
    requires_action: "bg-blue-500/15 text-blue-300 border-blue-500/30",
    failed: "bg-red-500/15 text-red-300 border-red-500/30",
    cancelled: "bg-gray-500/15 text-gray-400 border-gray-500/30",
  };
  const badgeClass = statusColors[status] || statusColors.completed;

  const usage = turn.usage || {};
  const totalTokens = usage.total_tokens ? `${usage.total_tokens.toLocaleString()} tok` : "";
  const cachedTokens = usage.total_cached_tokens
    ? `(${usage.total_cached_tokens.toLocaleString()} em cache)`
    : "";

  // Filtra steps intermediários (pensamentos e chamadas de ferramentas)
  const steps = turn.steps || [];
  const thoughtSteps = [];
  const toolSteps = [];

  for (const s of steps) {
    if (!s || typeof s !== "object") continue;
    if (s.type === "thought") {
      const txt = (s.content || [])
        .filter((c) => c && c.type === "text")
        .map((c) => c.text || "")
        .join("\n")
        .trim();
      if (txt) thoughtSteps.push(txt);
    } else if (
      [
        "function_call",
        "function_result",
        "code_execution_call",
        "code_execution_result",
        "google_search_call",
        "google_search_result",
      ].includes(s.type)
    ) {
      toolSteps.push(s);
    }
  }

  const thoughtsHtml = thoughtSteps.length
    ? `
      <details class="bg-studio-bg/70 border border-studio-border rounded-xl px-3.5 py-2 text-xs">
        <summary class="cursor-pointer text-gray-300 font-medium flex items-center justify-between">
          <span>💭 Pensamentos do Modelo / Agente (${thoughtSteps.length} etapa${thoughtSteps.length > 1 ? "s" : ""}${usage.total_thought_tokens ? ` · ${usage.total_thought_tokens.toLocaleString()} thought tokens` : ""})</span>
          <span class="text-[11px] text-gray-500">Expandir</span>
        </summary>
        <div class="mt-2 pt-2 border-t border-studio-border space-y-2 text-gray-300 font-mono text-[11px] whitespace-pre-wrap leading-relaxed">${escapeHtml(thoughtSteps.join("\n\n---\n\n"))}</div>
      </details>
    `
    : "";

  const toolsHtml = toolSteps.length
    ? `
      <details class="bg-studio-bg/70 border border-studio-border rounded-xl px-3.5 py-2 text-xs">
        <summary class="cursor-pointer text-amber-300/90 font-medium flex items-center justify-between">
          <span>🔧 Execução de Ferramentas & Sandbox (${toolSteps.length} evento${toolSteps.length > 1 ? "s" : ""})</span>
          <span class="text-[11px] text-gray-500">Expandir</span>
        </summary>
        <div class="mt-2 pt-2 border-t border-studio-border space-y-2">
          ${toolSteps
            .map(
              (ts) => `
            <div class="bg-studio-card p-2.5 rounded-lg border border-studio-border font-mono text-[11px]">
              <div class="text-blue-300 font-semibold mb-1">${escapeHtml(ts.type)}${ts.name ? `: ${escapeHtml(ts.name)}` : ""}</div>
              <pre class="text-gray-300 overflow-x-auto whitespace-pre-wrap">${escapeHtml(JSON.stringify(ts.arguments || ts.result || ts, null, 2))}</pre>
            </div>
          `
            )
            .join("")}
        </div>
      </details>
    `
    : "";

  const isLocalTurn =
    (turn.environment_id || "").startsWith("local:") ||
    (turn.interaction_id || "").startsWith("local_") ||
    (currentSession && currentSession.execution_mode === "local");

  const renderedOutput = turn.output_text
    ? sanitizeMarkdownHtml(marked.parse(turn.output_text))
    : status === "in_progress"
    ? `<div class="text-amber-300 text-xs flex items-center gap-2">⏳ ${
        isLocalTurn
          ? "O agente Antigravity está executando ferramentas diretamente na sua Máquina Local..."
          : "O agente Antigravity está executando esta tarefa no sandbox remoto..."
      }</div>`
    : `<div class="text-gray-500 italic text-xs">(Sem texto de saída final neste turno)</div>`;

  const incompleteBanner =
    status === "incomplete"
      ? `
      <div class="mt-3 p-3 rounded-xl bg-orange-500/15 border border-orange-500/40 flex items-center justify-between text-xs">
        <div class="text-orange-200">
          ⚠️ <strong>Interação pausada (status: incomplete)</strong> — O limite de <code>max_total_tokens</code> ou passos foi atingido. O estado e o ambiente estão preservados.
        </div>
        <button
          onclick="continueIncompleteTurn(${escapeJsAttr(turn.interaction_id)}, ${escapeJsAttr(turn.environment_id || "")})"
          class="px-3 py-1.5 rounded-lg bg-orange-500 hover:bg-orange-400 text-gray-950 font-semibold shrink-0 ml-3"
        >
          ▶️ Continuar de onde parou
        </button>
      </div>
    `
      : "";

  const inProgressBanner =
    status === "in_progress"
      ? `
      <div class="mt-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between text-xs">
        <div class="text-amber-200">
          🔄 Execução em andamento ${isLocalTurn ? "(💻 Máquina Local)" : "(☁️ Sandbox Remoto)"} — ID: <code>${escapeHtml(turn.interaction_id)}</code>
        </div>
        <div class="flex items-center gap-2">
          <button
            onclick="pollTurnOnce(${escapeJsAttr(currentSession.id)}, ${escapeJsAttr(turn.interaction_id)})"
            class="px-2.5 py-1 rounded bg-studio-card hover:bg-gray-700 text-gray-200 border border-studio-border"
          >
            ↻ Atualizar agora
          </button>
          <button
            onclick="cancelRunningTurn(${escapeJsAttr(currentSession.id)}, ${escapeJsAttr(turn.interaction_id)}, this)"
            class="px-2.5 py-1 rounded bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/30 font-medium transition"
          >
            ⏹ Cancelar
          </button>
        </div>
      </div>
    `
      : "";

  const rawObj = turn.raw && typeof turn.raw === "object" ? turn.raw : {};
  const rawErrors = Array.isArray(rawObj.errors)
    ? rawObj.errors
    : rawObj.error
    ? [rawObj.error]
    : [];
  const apiErrorItems = rawErrors
    .map((err) => {
      if (typeof err === "string") return escapeHtml(err);
      if (err && typeof err === "object") {
        const code = err.code ? `<strong>[${escapeHtml(String(err.code))}]</strong> ` : "";
        const msg = escapeHtml(String(err.message || err.detail || JSON.stringify(err)));
        return `${code}${msg}`;
      }
      return "";
    })
    .filter(Boolean);

  const apiErrorBanner =
    apiErrorItems.length > 0
      ? `
      <div class="mt-3 p-3 rounded-xl bg-red-500/15 border border-red-500/40 text-xs text-red-200 space-y-1">
        <div class="font-semibold text-red-300">❌ Erro retornado pela API do Google:</div>
        ${apiErrorItems.map((item) => `<div>${item}</div>`).join("")}
      </div>
    `
      : (status === "failed" || status === "cancelled") && !turn.output_text && !rawObj._user_cancelled
      ? `
      <div class="mt-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
        ⚠️ A API encerrou este turno com status <code>${escapeHtml(status)}</code> sem detalhar o motivo no JSON (comum quando há esgotamento de cota/capacidade no servidor, como <code>RESOURCE_EXHAUSTED</code>, ou indisponibilidade momentânea).
      </div>
    `
      : "";

  const promptDateTimeStr = formatDateTimePtBr(turn.created_at);

  return `
    <div class="max-w-4xl mx-auto bg-studio-panel border border-studio-border rounded-2xl overflow-hidden shadow-lg">
      <!-- Turn Metadata Header -->
      <div class="px-4 py-2.5 bg-studio-card/70 border-b border-studio-border flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-bold text-white bg-blue-500/20 border border-blue-500/40 px-2 py-0.5 rounded">Turno #${turnNumber}</span>
          <span class="px-2 py-0.5 rounded border ${badgeClass} font-mono">${escapeHtml(status)}</span>
          ${
            promptDateTimeStr
              ? `<span class="text-sky-300 bg-sky-500/10 border border-sky-500/30 px-2 py-0.5 rounded font-mono" title="Data e hora do envio do prompt pelo usuário (${escapeHtml(turn.created_at || "")})">🕒 ${escapeHtml(promptDateTimeStr)}</span>`
              : ""
          }
          <span class="text-gray-400 font-mono" title="ID desta interação">
            id: <code class="text-blue-300">${escapeHtml(turn.interaction_id)}</code>
            <button onclick="navigator.clipboard.writeText(${escapeJsAttr(turn.interaction_id)})" class="hover:text-white ml-0.5" title="Copiar ID">📋</button>
          </span>
          ${
            turn.previous_interaction_id
              ? `<span class="text-gray-500 font-mono" title="Encadeado a partir deste previous_interaction_id">← prev: <code class="text-gray-300">${escapeHtml(turn.previous_interaction_id.slice(0, 16))}...</code></span>`
              : `<span class="text-gray-500 font-mono">(Raiz da conversa)</span>`
          }
          ${
            turn.environment_id
              ? `<span class="${
                  turn.environment_id.startsWith("local:")
                    ? "text-emerald-300 bg-emerald-500/15 border-emerald-500/40"
                    : "text-purple-300 bg-purple-500/10 border-purple-500/30"
                } font-mono border px-1.5 py-0.5 rounded">${escapeHtml(turn.environment_id)}</span>`
              : ""
          }
        </div>

        <div class="flex items-center gap-2">
          ${
            totalTokens
              ? `<span class="text-gray-400 font-mono">${totalTokens} <span class="text-emerald-400">${cachedTokens}</span></span>`
              : ""
          }
          <button
            onclick="useTurnAsPreviousId(${escapeJsAttr(turn.interaction_id)}, ${escapeJsAttr(turn.environment_id || "")})"
            class="px-2 py-0.5 rounded bg-studio-bg hover:bg-gray-800 text-blue-300 border border-studio-border transition"
            title="Definir este turno como o previous_interaction_id ativo"
          >
            🎯 Apontar ID aqui
          </button>
          <button
            onclick="forkFromTurn(${escapeJsAttr(turn.interaction_id)})"
            class="px-2 py-0.5 rounded bg-studio-bg hover:bg-gray-800 text-emerald-300 border border-studio-border transition"
            title="Criar uma nova sessão ramificando a conversa a partir deste turno"
          >
            🌿 Ramificar (Fork)
          </button>
        </div>
      </div>

      <!-- Turn Content Body -->
      <div class="p-4 space-y-4">
        <!-- User Input -->
        <div class="bg-studio-card/90 border border-studio-border rounded-xl p-3.5">
          <div class="flex items-center justify-between gap-2 mb-1">
            <div class="text-[11px] font-semibold uppercase tracking-wider text-blue-300">👤 Usuário (User Input)</div>
            ${
              promptDateTimeStr
                ? `<div class="text-[11px] font-mono text-gray-400" title="Data/Hora do prompt">🕒 ${escapeHtml(promptDateTimeStr)}</div>`
                : ""
            }
          </div>
          <div class="text-sm text-gray-100 whitespace-pre-wrap">${escapeHtml(turn.user_input_text || "(Input não retornado)")}</div>
        </div>

        <!-- Intermediate Steps: Thoughts & Tools -->
        ${thoughtsHtml}
        ${toolsHtml}

        <!-- Final Model/Agent Output -->
        <div class="bg-studio-bg/50 border border-studio-border rounded-xl p-4">
          <div class="text-[11px] font-semibold uppercase tracking-wider text-emerald-300 mb-2">🤖 Resposta do Antigravity / Gemini</div>
          <div class="prose-studio text-sm text-gray-100 leading-relaxed overflow-x-auto">${renderedOutput}</div>
          ${incompleteBanner}
          ${apiErrorBanner}
          ${inProgressBanner}
        </div>
      </div>
    </div>
  `;
}

async function sendPrompt(overridePrompt = null) {
  if (!currentSession) return;
  const promptEl = document.getElementById("promptInput");
  const promptText = overridePrompt !== null ? overridePrompt : promptEl.value.trim();
  if (!promptText) return;

  const sendBtn = document.getElementById("sendBtn");
  const sendBtnText = document.getElementById("sendBtnText");
  sendBtn.disabled = true;
  sendBtnText.textContent = "Executando...";

  if (overridePrompt === null) {
    promptEl.value = "";
  }

  const execMode = currentSession.execution_mode || "remote";
  const localWorkdir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || "";

  const body = {
    prompt: promptText,
    mode: currentSession.mode || "agent",
    execution_mode: execMode,
    local_workdir: localWorkdir,
    agent_name: document.getElementById("agentSelect").value,
    model_name: document.getElementById("modelSelect").value,
    previous_interaction_id: document.getElementById("prevInteractionIdInput").value.trim(),
    environment_id: document.getElementById("environmentIdInput").value.trim(),
    max_total_tokens: parseInt(document.getElementById("maxTokensInput").value || "0", 10),
    system_instruction: document.getElementById("sysInstructionInput").value,
    background: document.getElementById("backgroundToggle").checked,
    sources: currentSession ? (currentSession.sources || []) : [],
  };

  try {
    const res = await fetchWithRetry(`/api/sessions/${currentSession.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, 3);
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || "Erro ao executar interação.");
    }

    currentSession = data.session;
    syncInputsFromSession();
    await loadSessionsList();
    renderChatTurns();

    const latest = data.latest_interaction || {};
    if (latest.status === "in_progress") {
      startPollingTurn(currentSession.id, latest.id);
    }
  } catch (err) {
    alert("Erro na execução do agente:\n\n" + err.message);
    if (overridePrompt === null) {
      promptEl.value = promptText;
    }
  } finally {
    sendBtn.disabled = false;
    sendBtnText.textContent = "Run";
  }
}

function continueIncompleteTurn(interactionId, environmentId) {
  document.getElementById("prevInteractionIdInput").value = interactionId;
  if (environmentId) {
    document.getElementById("environmentIdInput").value = environmentId;
  }
  updateHeaderAndComposerBadges();
  sendPrompt("continue");
}

function useTurnAsPreviousId(interactionId, environmentId) {
  document.getElementById("prevInteractionIdInput").value = interactionId;
  if (environmentId) {
    document.getElementById("environmentIdInput").value = environmentId;
  }
  saveSessionSettings();
}

async function forkFromTurn(interactionId) {
  if (!currentSession) return;
  try {
    const res = await fetch(`/api/sessions/${currentSession.id}/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ up_to_interaction_id: interactionId }),
    });
    const forked = await res.json();
    if (!res.ok) throw new Error(forked.detail || "Erro ao criar Fork.");
    await loadSessionsList();
    await selectSession(forked.id);
  } catch (err) {
    alert("Erro ao ramificar conversa: " + err.message);
  }
}

function startPollingTurn(sessionId, interactionId) {
  stopPolling();
  const myGen = ++pollGeneration;
  let currentPolledId = interactionId;
  const intervalMs = String(interactionId || "").startsWith("local_") ? 1500 : 4000;
  activePollTimer = setInterval(async () => {
    if (isPollingInFlight || myGen !== pollGeneration) return;
    isPollingInFlight = true;
    try {
      const nextId = await pollTurnOnce(sessionId, currentPolledId, myGen);
      if (nextId && nextId !== currentPolledId) {
        currentPolledId = nextId;
      }
    } finally {
      isPollingInFlight = false;
    }
  }, intervalMs);
}

function stopPolling() {
  pollGeneration++;
  isPollingInFlight = false;
  if (activePollTimer) {
    clearInterval(activePollTimer);
    activePollTimer = null;
  }
}

async function pollTurnOnce(sessionId, interactionId, gen = pollGeneration) {
  try {
    const res = await fetchWithRetry(`/api/sessions/${sessionId}/turns/${interactionId}/poll`, {}, 2);
    if (!res.ok || gen !== pollGeneration) return interactionId;
    const data = await res.json();
    if (gen !== pollGeneration) return interactionId;
    currentSession = data.session;
    syncInputsFromSession();
    renderChatTurns();
    const latest = data.latest_interaction;
    if (latest && latest.status !== "in_progress") {
      stopPolling();
      await loadSessionsList();
    }
    return (latest && latest.id) ? latest.id : interactionId;
  } catch (err) {
    console.error("Erro no polling:", err);
    return interactionId;
  }
}

async function cancelRunningTurn(sessionId, interactionId, btnEl = null) {
  stopPolling();
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = "⏳ Cancelando...";
  }
  try {
    const res = await fetchWithRetry(`/api/sessions/${sessionId}/turns/${interactionId}/cancel`, {
      method: "POST",
    }, 2);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `HTTP ${res.status}`);
    }
    stopPolling();
    if (data.session) {
      currentSession = data.session;
      syncInputsFromSession();
      renderChatTurns();
      await loadSessionsList();
    }
  } catch (err) {
    alert("Erro ao cancelar execução: " + err.message);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerHTML = "⏹ Cancelar";
    }
  }
}

// MODAL IMPORTAÇÃO POR INTERACTION_ID
function openImportModal() {
  document.getElementById("importErrorBox").classList.add("hidden");
  document.getElementById("importModal").classList.remove("hidden");
  document.getElementById("importModal").classList.add("flex");
  document.getElementById("importInteractionId").focus();
}

function closeImportModal() {
  document.getElementById("importModal").classList.add("hidden");
  document.getElementById("importModal").classList.remove("flex");
}

async function submitImportChain() {
  const interactionId = document.getElementById("importInteractionId").value.trim();
  const environmentId = document.getElementById("importEnvironmentId").value.trim();
  const title = document.getElementById("importTitle").value.trim();
  const modeRadio = document.querySelector('input[name="importModeRadio"]:checked').value;
  const errBox = document.getElementById("importErrorBox");
  const btn = document.getElementById("confirmImportBtn");

  if (!interactionId) {
    errBox.textContent = "Informe o Interaction ID (v1_...).";
    errBox.classList.remove("hidden");
    return;
  }

  errBox.classList.add("hidden");
  btn.disabled = true;
  btn.textContent = "Recuperando na API...";

  try {
    const res = await fetch("/api/sessions/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        interaction_id: interactionId,
        environment_id: environmentId,
        title: title,
        mode: currentSession ? currentSession.mode : "agent",
        agent_name: document.getElementById("agentSelect").value,
        model_name: document.getElementById("modelSelect").value,
        fetch_history: modeRadio === "fetch",
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.detail || "Falha ao importar conversa.");
    }

    closeImportModal();
    document.getElementById("importInteractionId").value = "";
    document.getElementById("importEnvironmentId").value = "";
    document.getElementById("importTitle").value = "";

    await loadSessionsList();
    await selectSession(data.session.id);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "Importar Conversa";
  }
}

// MODAL GET CODE
function openCodeModal() {
  const prevId = document.getElementById("prevInteractionIdInput").value.trim();
  const envId = document.getElementById("environmentIdInput").value.trim() || "remote";
  const agent = document.getElementById("agentSelect").value;
  const model = document.getElementById("modelSelect").value;
  const mode = currentSession ? currentSession.mode : "agent";
  const localDir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || ".";

  let pyCode = "";
  let curlCode = "";

  const sources = currentSession ? (currentSession.sources || []) : [];
  let pyEnvStr = `"${envId}"`;
  let curlEnvStr = `"${envId}"`;

  if (!prevId && (envId === "remote" || !envId) && sources.length > 0) {
    pyEnvStr = JSON.stringify({ type: "remote", sources: sources }, null, 4).replace(/\n/g, "\n    ");
    curlEnvStr = JSON.stringify({ type: "remote", sources: sources }, null, 4).replace(/\n/g, "\n    ");
  }

  if (mode === "agent") {
    pyCode = `from google import genai

client = genai.Client()

interaction = client.interactions.create(
    agent="${agent}",
    input="Sua próxima instrução aqui...",${prevId ? `\n    previous_interaction_id="${prevId}",` : ""}
    environment=${pyEnvStr},
    agent_config={
        "type": "antigravity",
        "model": "${model}",
    },
)

print("Novo Interaction ID:", interaction.id)
print("Environment ID:", interaction.environment_id)
print(interaction.output_text)`;

    curlCode = `curl -X POST "https://generativelanguage.googleapis.com/v1beta/interactions" \\
  -H "Content-Type: application/json" \\
  -H "x-goog-api-key: $GEMINI_API_KEY" \\
  -d '{
    "agent": "${agent}",
    "input": "Sua próxima instrução aqui...",${prevId ? `\n    "previous_interaction_id": "${prevId}",` : ""}
    "environment": ${curlEnvStr},
    "agent_config": {
      "type": "antigravity",
      "model": "${model}"
    }
  }'`;
  } else {
    pyCode = `from google import genai

client = genai.Client()

interaction = client.interactions.create(
    model="${model}",
    input="Sua próxima mensagem aqui...",${prevId ? `\n    previous_interaction_id="${prevId}",` : ""}
)

print("Novo Interaction ID:", interaction.id)
print(interaction.output_text)`;

    curlCode = `curl -X POST "https://generativelanguage.googleapis.com/v1beta/interactions" \\
  -H "Content-Type: application/json" \\
  -H "x-goog-api-key: $GEMINI_API_KEY" \\
  -d '{
    "model": "${model}",
    "input": "Sua próxima mensagem aqui..."${prevId ? `,\n    "previous_interaction_id": "${prevId}"` : ""}
  }'`;
  }

  const cleanEnv = (!envId || envId === "remote" || envId.startsWith("local:")) ? "<ENVIRONMENT_ID>" : envId.replace(/^environments\//, "");
  const uploadedFiles = currentSession ? (currentSession.uploaded_files || []) : [];
  const lastUploaded = uploadedFiles.length > 0 ? uploadedFiles[uploadedFiles.length - 1] : null;
  const sampleTarget = lastUploaded ? (lastUploaded.target_path || "/workspace/project") : "/workspace/project";
  const sampleRel = sampleTarget.replace(/^\/+/, "");

  const envUploadCode = `# --- Python SDK (google-genai) ---
from google import genai

client = genai.Client()
env_id = "${cleanEnv}"  # ou env = client.environments.create(); env_id = env.environment_id

# 1) Upload de arquivo único (sobrescrevendo se existir)
client.environments.files.upload(
    environment=env_id,
    path="${sampleRel}/main.py",
    file="local_dir/main.py",
    overwrite=True,
)

# 2) Upload de pasta compactada (.tar.gz) com extração automática no sandbox
client.environments.files.upload(
    environment=env_id,
    path="${sampleRel}",
    file="project.tar.gz",
    extract=True,
    overwrite=True,
)

# --- REST / cURL (Environments Upload API) ---
# Upload simples:
curl -X PUT \\
  "https://generativelanguage.googleapis.com/upload/v1beta/environments/${cleanEnv}/files/${sampleRel}/main.py?overwrite=true" \\
  -H "x-goog-api-key: $GEMINI_API_KEY" \\
  -H "Content-Type: text/x-python" \\
  --data-binary @local_dir/main.py

# Upload de arquivo .tar.gz com extração automática (extract=true):
curl -X PUT \\
  "https://generativelanguage.googleapis.com/upload/v1beta/environments/${cleanEnv}/files/${sampleRel}?extract=true&overwrite=true" \\
  -H "x-goog-api-key: $GEMINI_API_KEY" \\
  -H "Content-Type: application/gzip" \\
  --data-binary @project.tar.gz`;

  const localCliCode = `# 1) Modo Interativo no Terminal Local (estilo gemini-cli / claude code):
python run.py --cli --workdir "${localDir}" --model "${model}"

# 2) Execução One-Shot direto do seu terminal:
python run.py --cli --workdir "${localDir}" -p "Analise os arquivos deste projeto e rode os testes"

# 3) Uso programático do Agente Local em Python:
import asyncio
from app.local_agent import run_local_agent_turn

res = asyncio.run(run_local_agent_turn(
    prompt="Liste os arquivos da pasta e crie um resumo em RESUMO.md",
    workdir=r"${localDir}",
    model_name="${model}",
))
print(res["output_text"])`;

  document.getElementById("pythonCodeSnippet").textContent = pyCode;
  document.getElementById("curlCodeSnippet").textContent = curlCode;
  const envUploadEl = document.getElementById("envUploadCodeSnippet");
  if (envUploadEl) {
    envUploadEl.textContent = envUploadCode;
  }
  const localCliEl = document.getElementById("localCliCodeSnippet");
  if (localCliEl) {
    localCliEl.textContent = localCliCode;
  }
  document.getElementById("codeModal").classList.remove("hidden");
  document.getElementById("codeModal").classList.add("flex");
}

function closeCodeModal() {
  document.getElementById("codeModal").classList.add("hidden");
  document.getElementById("codeModal").classList.remove("flex");
}

// MODAL API KEY
function openApiKeyModal() {
  document.getElementById("apiKeyModal").classList.remove("hidden");
  document.getElementById("apiKeyModal").classList.add("flex");
  document.getElementById("apiKeyInput").focus();
}

function closeApiKeyModal() {
  document.getElementById("apiKeyModal").classList.add("hidden");
  document.getElementById("apiKeyModal").classList.remove("flex");
}

async function saveApiKey() {
  const key = document.getElementById("apiKeyInput").value.trim();
  await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: key }),
  });
  document.getElementById("apiKeyInput").value = "";
  closeApiKeyModal();
  const hasKey = await checkApiKeyStatus();
  if (hasKey) {
    syncCloudSessions(true);
  }
}

function exportCurrentSessionMarkdown() {
  if (!currentSession) return;
  window.open(`/api/sessions/${currentSession.id}/export/markdown`, "_blank");
}

async function downloadActiveEnvironmentSnapshot() {
  const envInputVal = (document.getElementById("environmentIdInput").value || "").trim();
  const sessionEnvVal = currentSession ? (currentSession.environment_id || "").trim() : "";
  const targetEnv = envInputVal || sessionEnvVal;

  if (!targetEnv || targetEnv === "remote") {
    alert(
      "⚠️ Nenhum ambiente remoto ativo nesta sessão ainda.\n\n" +
      "Envie uma mensagem primeiro ou clique em '⚡ Provisionar' / '⬆️ Upload Ambiente' para criar o container sandbox ('environment_id'). " +
      "Assim que o ambiente for provisionado, o botão Download baixará o snapshot compactado (.tar.gz) com todos os arquivos do ambiente."
    );
    return;
  }

  const btnSidebar = document.getElementById("sidebarDownloadEnvBtn");
  const btnHeader = document.getElementById("headerDownloadEnvBtn");
  const originalSidebarText = btnSidebar ? btnSidebar.innerHTML : "";
  const originalHeaderText = btnHeader ? btnHeader.innerHTML : "";

  if (btnSidebar) btnSidebar.innerHTML = '<span>⏳</span><span>Baixando snapshot...</span>';
  if (btnHeader) btnHeader.innerHTML = '<span>⏳</span><span>Baixando...</span>';

  try {
    const url = (currentSession && currentSession.id && currentSession.environment_id === targetEnv)
      ? `/api/sessions/${currentSession.id}/environment/download`
      : `/api/environments/${encodeURIComponent(targetEnv)}/download`;

    const resp = await fetch(url);
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ detail: "Erro desconhecido ao baixar snapshot." }));
      throw new Error(err.detail || `HTTP ${resp.status}`);
    }

    const blob = await resp.blob();
    const disposition = resp.headers.get("content-disposition");
    let filename = `environment_snapshot_${targetEnv}.tar.gz`;
    if (disposition && disposition.includes("filename=")) {
      const match = disposition.match(/filename=["']?([^"';]+)["']?/);
      if (match && match[1]) {
        filename = match[1].trim();
      }
    }

    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = downloadUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(downloadUrl);
  } catch (err) {
    alert(`❌ Falha ao baixar snapshot do ambiente:\n${err.message}`);
  } finally {
    if (btnSidebar) btnSidebar.innerHTML = originalSidebarText;
    if (btnHeader) btnHeader.innerHTML = originalHeaderText;
  }
}

function copyActivePrevId() {
  const val = document.getElementById("prevInteractionIdInput").value.trim();
  if (!val) return;
  navigator.clipboard.writeText(val);
}

function copyActiveEnvId() {
  const val = document.getElementById("environmentIdInput").value.trim();
  if (!val) return;
  navigator.clipboard.writeText(val);
}

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeJsAttr(val) {
  return escapeHtml(JSON.stringify(val === undefined || val === null ? "" : val));
}

function sanitizeMarkdownHtml(rawHtml) {
  if (!rawHtml) return "";
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(String(rawHtml), "text/html");
    const blockedTags = [
      "script", "iframe", "object", "embed", "form", "input", "button",
      "textarea", "select", "style", "link", "meta", "base", "svg", "math",
    ];
    doc.querySelectorAll(blockedTags.join(",")).forEach((el) => el.remove());

    const allNodes = doc.body.querySelectorAll("*");
    allNodes.forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = (attr.value || "").replace(/[\u0000-\u0020]+/g, "").toLowerCase();
        if (name.startsWith("on") || name === "srcdoc" || name === "formaction" || name === "style") {
          el.removeAttribute(attr.name);
          continue;
        }
        if (
          (name === "href" || name === "src" || name === "xlink:href" || name === "action") &&
          (val.startsWith("javascript:") || val.startsWith("vbscript:") || val.startsWith("data:text/html"))
        ) {
          el.removeAttribute(attr.name);
        }
      }
      if (el.tagName.toLowerCase() === "a") {
        el.setAttribute("rel", "noopener noreferrer");
        const href = el.getAttribute("href") || "";
        if (/^https?:\/\//i.test(href)) {
          el.setAttribute("target", "_blank");
        }
      }
    });
    return doc.body.innerHTML;
  } catch (_) {
    return escapeHtml(rawHtml);
  }
}

// GERENCIAMENTO DE SOURCES (REPOSITÓRIOS GITHUB / GCS / INLINE)
function renderSourcesList() {
  const container = document.getElementById("sourcesList");
  if (!container) return;
  const sources = (currentSession && currentSession.sources) ? currentSession.sources : [];

  if (sources.length === 0) {
    container.innerHTML = `
      <div id="sourcesEmptyState" class="text-[11px] text-gray-500 italic py-2 text-center bg-studio-bg/60 rounded-lg border border-dashed border-studio-border">
        Nenhuma fonte configurada. Clique em "＋ Adicionar Fonte" para clonar um repositório GitHub ou use "⬆️ Upload Direto ao Ambiente".
      </div>
    `;
    return;
  }

  container.innerHTML = sources
    .map((s, idx) => {
      let icon = "📦";
      let title = s.source || "Fonte";
      if (s.type === "gcs") {
        icon = "☁️";
      } else if (s.type === "inline") {
        icon = "📝";
        title = `Inline: ${s.target || "arquivo"}`;
      }

      return `
        <div class="flex items-center justify-between gap-2 bg-studio-bg p-2 rounded-lg border border-studio-border text-xs group hover:border-emerald-500/40 transition">
          <div class="flex items-center gap-2 min-w-0">
            <span class="text-sm shrink-0">${icon}</span>
            <div class="min-w-0">
              <div class="font-medium text-emerald-300 truncate text-[11px]" title="${escapeHtml(title)}">
                ${escapeHtml(title)}
              </div>
              <div class="font-mono text-[10px] text-gray-400 truncate">
                ➜ ${escapeHtml(s.target || "/workspace")}
              </div>
            </div>
          </div>
          <button
            onclick="removeSource(${idx})"
            class="text-gray-500 hover:text-red-400 p-1 rounded transition shrink-0"
            title="Remover esta fonte"
          >
            ✕
          </button>
        </div>
      `;
    })
    .join("");
}

function openAddSourceModal() {
  document.getElementById("sourceTypeSelect").value = "repository";
  document.getElementById("sourceUrlInput").value = "";
  document.getElementById("sourceContentInput").value = "";
  document.getElementById("sourceTargetInput").value = "/workspace";
  document.getElementById("addSourceErrorBox").classList.add("hidden");
  onSourceTypeChanged();

  const modal = document.getElementById("addSourceModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  document.getElementById("sourceUrlInput").focus();
}

function closeAddSourceModal() {
  const modal = document.getElementById("addSourceModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

function onSourceTypeChanged() {
  const type = document.getElementById("sourceTypeSelect").value;
  const urlGroup = document.getElementById("sourceUrlFieldGroup");
  const contentGroup = document.getElementById("sourceContentFieldGroup");
  const urlLabel = document.getElementById("sourceUrlLabel");
  const urlInput = document.getElementById("sourceUrlInput");

  if (type === "direct_upload") {
    closeAddSourceModal();
    openUploadEnvModal("folder");
    return;
  }

  if (type === "repository") {
    urlGroup.classList.remove("hidden");
    contentGroup.classList.add("hidden");
    urlLabel.textContent = "URL do Repositório Git *";
    urlInput.placeholder = "https://github.com/usuario/meu-projeto";
  } else if (type === "gcs") {
    urlGroup.classList.remove("hidden");
    contentGroup.classList.add("hidden");
    urlLabel.textContent = "Caminho Google Cloud Storage (GCS) *";
    urlInput.placeholder = "gs://cloud-samples-data/bigquery/us-states/";
  } else if (type === "inline") {
    urlGroup.classList.add("hidden");
    contentGroup.classList.remove("hidden");
    document.getElementById("sourceTargetInput").placeholder = "/workspace/notes.txt";
  }
}

function onSourceUrlInput(val) {
  const type = document.getElementById("sourceTypeSelect").value;
  if (type !== "repository") return;
  const targetEl = document.getElementById("sourceTargetInput");
  const trimmed = (val || "").trim();
  if (!trimmed) return;

  const cleanUrl = trimmed.replace(/\.git$/i, "").replace(/\/+$/, "");
  const parts = cleanUrl.split("/");
  if (parts.length >= 2) {
    const repoName = parts[parts.length - 1];
    if (repoName && !repoName.startsWith("http")) {
      targetEl.value = `/workspace/${repoName}`;
    }
  }
}

async function submitAddSource() {
  const errBox = document.getElementById("addSourceErrorBox");
  errBox.classList.add("hidden");

  const type = document.getElementById("sourceTypeSelect").value;
  if (type === "direct_upload") {
    closeAddSourceModal();
    openUploadEnvModal("folder");
    return;
  }

  const target = document.getElementById("sourceTargetInput").value.trim();

  if (!target) {
    errBox.textContent = "O caminho de destino (target) no contêiner é obrigatório.";
    errBox.classList.remove("hidden");
    return;
  }
  if (!target.startsWith("/")) {
    errBox.textContent = "O target deve ser um caminho absoluto (ex: /workspace/meu-projeto).";
    errBox.classList.remove("hidden");
    return;
  }
  if (target === "/" || target === "") {
    errBox.textContent = "Não é permitido montar diretamente na raiz '/'. Especifique um subdiretório como /workspace/projeto.";
    errBox.classList.remove("hidden");
    return;
  }

  let sourceObj = { type, target };

  if (type === "repository" || type === "gcs") {
    const url = document.getElementById("sourceUrlInput").value.trim();
    if (!url) {
      errBox.textContent = type === "repository"
        ? "Informe a URL do repositório Git (ex: https://github.com/octocat/Spoon-Knife)."
        : "Informe a URI do Cloud Storage (ex: gs://bucket/path).";
      errBox.classList.remove("hidden");
      return;
    }
    sourceObj.source = url;
  } else if (type === "inline") {
    const content = document.getElementById("sourceContentInput").value;
    sourceObj.content = content;
  }

  if (!currentSession.sources) {
    currentSession.sources = [];
  }
  currentSession.sources.push(sourceObj);

  closeAddSourceModal();
  renderSourcesList();
  await saveSessionSettings();
}

async function removeSource(index) {
  if (!currentSession || !currentSession.sources) return;
  currentSession.sources.splice(index, 1);
  renderSourcesList();
  await saveSessionSettings();
}

// ============================================================================
// UPLOAD DIRETO VIA API DE AMBIENTES (ENVIRONMENTS API)
// PUT /upload/v1beta/environments/{environment_id}/files/{path}
// ============================================================================

let currentUploadModalMode = "single"; // 'single' | 'folder' | 'archive'
let selectedUploadFiles = [];

function formatBytesSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function renderUploadedFilesList() {
  const group = document.getElementById("uploadedFilesGroup");
  const container = document.getElementById("uploadedFilesList");
  const countBadge = document.getElementById("uploadedFilesCountBadge");
  if (!group || !container) return;

  const uploaded = (currentSession && Array.isArray(currentSession.uploaded_files))
    ? currentSession.uploaded_files
    : [];

  if (uploaded.length === 0) {
    group.classList.add("hidden");
    container.innerHTML = "";
    if (countBadge) countBadge.textContent = "0";
    return;
  }

  group.classList.remove("hidden");
  if (countBadge) countBadge.textContent = String(uploaded.length);

  container.innerHTML = uploaded
    .map((item, idx) => {
      const icon = item.extract ? "📦" : "📄";
      const label = item.summary || item.target_path || "Upload";
      const targetPath = item.target_path || "/workspace";
      const sizeStr = formatBytesSize(item.size_bytes || 0);
      const flags = [];
      if (item.extract) flags.push("extract=true");
      if (item.overwrite) flags.push("overwrite=true");
      if (item.resumable) flags.push("resumable");

      return `
        <div class="flex items-center justify-between gap-2 bg-studio-bg p-2 rounded-lg border border-blue-500/30 text-xs group hover:border-blue-400/60 transition">
          <div class="flex items-center gap-2 min-w-0">
            <span class="text-sm shrink-0">${icon}</span>
            <div class="min-w-0">
              <div class="font-medium text-blue-300 truncate text-[11px]" title="${escapeHtml(label)}">
                ${escapeHtml(label)} <span class="text-[10px] text-gray-500">(${sizeStr})</span>
              </div>
              <div class="font-mono text-[10px] text-gray-400 truncate" title="${escapeHtml(targetPath)}">
                ➜ ${escapeHtml(targetPath)} ${flags.length ? `<span class="text-emerald-400/80">[${flags.join(", ")}]</span>` : ""}
              </div>
            </div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button
              onclick="downloadSpecificEnvFile(${escapeJsAttr(targetPath)}, this)"
              class="text-blue-300 hover:text-white bg-blue-500/15 hover:bg-blue-500/30 border border-blue-500/30 px-1.5 py-0.5 rounded text-[10px] transition"
              title="Baixar este arquivo/pasta do ambiente"
            >
              ⬇️
            </button>
            <button
              onclick="removeUploadedFileRecord(${idx})"
              class="text-gray-500 hover:text-red-400 p-1 rounded transition"
              title="Remover registro da lista"
            >
              ✕
            </button>
          </div>
        </div>
      `;
    })
    .join("");
}

async function removeUploadedFileRecord(index) {
  if (!currentSession || !Array.isArray(currentSession.uploaded_files)) return;
  currentSession.uploaded_files.splice(index, 1);
  renderUploadedFilesList();
  await saveSessionSettings();
}

async function provisionSessionEnvironmentNow() {
  if (!currentSession) return;
  const envInput = document.getElementById("environmentIdInput");
  const currentEnv = (envInput.value || "").trim();
  if (currentEnv && currentEnv !== "remote") {
    alert(`✅ Esta sessão já possui um ambiente provisionado:\n\n${currentEnv}\n\nSe quiser criar outro do zero, clique primeiro em 'Resetar' ao lado do Environment ID.`);
    return;
  }

  try {
    const res = await fetch(`/api/sessions/${currentSession.id}/environment/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sources: currentSession.sources || [],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `HTTP ${res.status}`);
    }

    currentSession = data.session || currentSession;
    syncInputsFromSession();
    await loadSessionsList();
    alert(`✅ Ambiente remoto provisionado com sucesso via Environments API!\n\nenvironment_id: ${data.environment_id}`);
  } catch (err) {
    alert(`❌ Falha ao provisionar ambiente remoto:\n${err.message}`);
  }
}

function openUploadEnvModal(initialMode = "single") {
  selectedUploadFiles = [];
  const fileSingle = document.getElementById("uploadSingleFileInput");
  const fileFolder = document.getElementById("uploadFolderInput");
  const fileArchive = document.getElementById("uploadArchiveInput");
  if (fileSingle) fileSingle.value = "";
  if (fileFolder) fileFolder.value = "";
  if (fileArchive) fileArchive.value = "";

  const errBox = document.getElementById("uploadEnvErrorBox");
  const okBox = document.getElementById("uploadEnvSuccessBox");
  if (errBox) errBox.classList.add("hidden");
  if (okBox) okBox.classList.add("hidden");

  const envId = (document.getElementById("environmentIdInput").value || "").trim();
  const badge = document.getElementById("uploadModalEnvBadge");
  if (badge) {
    if (envId && envId !== "remote") {
      badge.textContent = envId;
      badge.className = "font-mono text-xs text-blue-300 bg-blue-950/60 px-2.5 py-1 rounded border border-blue-500/30";
    } else {
      badge.textContent = "remote (será provisionado automaticamente antes do upload)";
      badge.className = "font-mono text-xs text-amber-300 bg-amber-950/60 px-2.5 py-1 rounded border border-amber-500/30";
    }
  }

  setUploadModalMode(initialMode || "single");

  const modal = document.getElementById("uploadEnvModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
}

function closeUploadEnvModal() {
  const modal = document.getElementById("uploadEnvModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

function setUploadModalMode(mode) {
  currentUploadModalMode = mode;
  selectedUploadFiles = [];

  const tabSingle = document.getElementById("uploadTabSingle");
  const tabFolder = document.getElementById("uploadTabFolder");
  const tabArchive = document.getElementById("uploadTabArchive");

  const activeCls = "py-2 px-3 rounded-lg border border-blue-500/50 bg-blue-600/20 text-blue-300 font-semibold transition flex flex-col items-center gap-0.5";
  const inactiveCls = "py-2 px-3 rounded-lg border border-studio-border bg-studio-bg text-gray-400 hover:text-white transition flex flex-col items-center gap-0.5";

  if (tabSingle) tabSingle.className = mode === "single" ? activeCls : inactiveCls;
  if (tabFolder) tabFolder.className = mode === "folder" ? activeCls : inactiveCls;
  if (tabArchive) tabArchive.className = mode === "archive" ? activeCls : inactiveCls;

  const pickerIcon = document.getElementById("uploadPickerIcon");
  const pickerTitle = document.getElementById("uploadPickerTitle");
  const pickerSub = document.getElementById("uploadPickerSubtitle");
  const targetInput = document.getElementById("uploadTargetPathInput");
  const targetHint = document.getElementById("uploadTargetHint");
  const extractCheck = document.getElementById("uploadExtractCheckbox");
  const selectedBox = document.getElementById("uploadSelectedFilesSummary");

  if (selectedBox) selectedBox.classList.add("hidden");

  if (mode === "single") {
    if (pickerIcon) pickerIcon.textContent = "📄";
    if (pickerTitle) pickerTitle.textContent = "Clique para selecionar um ou mais arquivos";
    if (pickerSub) pickerSub.textContent = "Se escolher 1 arquivo, faz PUT direto no caminho destino. Se escolher vários, empacota e extrai.";
    if (targetInput) targetInput.value = "/workspace/main.py";
    if (targetHint) targetHint.textContent = "Para 1 arquivo, informe o caminho completo (ex: /workspace/main.py) ou diretório (/workspace/).";
    if (extractCheck) extractCheck.checked = false;
  } else if (mode === "folder") {
    if (pickerIcon) pickerIcon.textContent = "📁";
    if (pickerTitle) pickerTitle.textContent = "Clique para selecionar uma pasta local inteira";
    if (pickerSub) pickerSub.textContent = "O backend empacota automaticamente a pasta em .tar.gz em memória e envia com extract=true.";
    if (targetInput) targetInput.value = "/workspace/project";
    if (targetHint) targetHint.textContent = "Diretório de destino onde os arquivos da pasta serão extraídos no sandbox.";
    if (extractCheck) extractCheck.checked = true;
  } else if (mode === "archive") {
    if (pickerIcon) pickerIcon.textContent = "📦";
    if (pickerTitle) pickerTitle.textContent = "Clique para selecionar um arquivo .tar.gz ou .tar";
    if (pickerSub) pickerSub.textContent = "Envia o pacote compactado e extrai automaticamente no destino (extract=true).";
    if (targetInput) targetInput.value = "/workspace/project";
    if (targetHint) targetHint.textContent = "Diretório onde o conteúdo do .tar.gz será extraído.";
    if (extractCheck) extractCheck.checked = true;
  }

  updateUploadModalCodePreview();
}

function triggerUploadFilePicker() {
  if (currentUploadModalMode === "folder") {
    document.getElementById("uploadFolderInput").click();
  } else if (currentUploadModalMode === "archive") {
    document.getElementById("uploadArchiveInput").click();
  } else {
    document.getElementById("uploadSingleFileInput").click();
  }
}

function onUploadFilesSelected(inputElOrFiles) {
  const rawList = (inputElOrFiles && inputElOrFiles.files) ? inputElOrFiles.files : inputElOrFiles;
  const files = Array.from(rawList || []);
  selectedUploadFiles = files;

  const summaryBox = document.getElementById("uploadSelectedFilesSummary");
  const countText = document.getElementById("uploadSelectedCountText");
  const sizeText = document.getElementById("uploadSelectedSizeText");
  const listPreview = document.getElementById("uploadSelectedListPreview");
  const targetInput = document.getElementById("uploadTargetPathInput");
  const extractCheck = document.getElementById("uploadExtractCheckbox");

  if (files.length === 0) {
    if (summaryBox) summaryBox.classList.add("hidden");
    updateUploadModalCodePreview();
    return;
  }

  const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
  if (summaryBox) summaryBox.classList.remove("hidden");
  if (countText) countText.textContent = `${files.length} arquivo(s) selecionado(s)`;
  if (sizeText) sizeText.textContent = formatBytesSize(totalBytes);

  if (listPreview) {
    const previewItems = files.slice(0, 15).map((f) => {
      const rel = f.webkitRelativePath || f.name;
      return `• ${escapeHtml(rel)} (${formatBytesSize(f.size)})`;
    });
    if (files.length > 15) {
      previewItems.push(`... e mais ${files.length - 15} arquivo(s)`);
    }
    listPreview.innerHTML = previewItems.join("<br/>");
  }

  if (currentUploadModalMode === "single" && files.length === 1) {
    const fname = files[0].name;
    const isArchive = /\.(tar\.gz|tgz|tar)$/i.test(fname);
    if (isArchive) {
      if (extractCheck) extractCheck.checked = true;
      const baseName = fname.replace(/\.(tar\.gz|tgz|tar)$/i, "");
      if (targetInput) targetInput.value = `/workspace/${baseName}`;
    } else {
      if (extractCheck) extractCheck.checked = false;
      if (targetInput) targetInput.value = `/workspace/${fname}`;
    }
  } else if (currentUploadModalMode === "single" && files.length > 1) {
    if (extractCheck) extractCheck.checked = true;
    if (targetInput && targetInput.value.endsWith(".py")) {
      targetInput.value = "/workspace/project";
    }
  } else if (currentUploadModalMode === "folder" && files.length > 0) {
    if (extractCheck) extractCheck.checked = true;
    const firstRel = files[0].webkitRelativePath || "";
    const topFolder = firstRel.split("/")[0];
    if (topFolder && targetInput) {
      targetInput.value = `/workspace/${topFolder}`;
    }
  } else if (currentUploadModalMode === "archive" && files.length === 1) {
    if (extractCheck) extractCheck.checked = true;
    const baseName = files[0].name.replace(/\.(tar\.gz|tgz|tar)$/i, "");
    if (targetInput && baseName) {
      targetInput.value = `/workspace/${baseName}`;
    }
  }

  updateUploadModalCodePreview();
}

function updateUploadModalCodePreview() {
  const previewEl = document.getElementById("uploadModalCodePreview");
  if (!previewEl) return;

  const envIdRaw = (document.getElementById("environmentIdInput").value || "").trim();
  const cleanEnv = (!envIdRaw || envIdRaw === "remote") ? "<ENVIRONMENT_ID>" : envIdRaw.replace(/^environments\//, "");
  const targetVal = (document.getElementById("uploadTargetPathInput").value || "/workspace/project").trim();
  const relPath = targetVal.replace(/^\/+/, "") || "workspace/project";
  const overwrite = document.getElementById("uploadOverwriteCheckbox")?.checked ?? true;
  const extract = document.getElementById("uploadExtractCheckbox")?.checked ?? false;
  const resumable = document.getElementById("uploadResumableCheckbox")?.checked ?? false;

  const firstFile = selectedUploadFiles.length === 1 ? selectedUploadFiles[0].name : (extract ? "project.tar.gz" : "local_dir/main.py");
  const qParams = [];
  if (resumable) qParams.push("uploadType=resumable");
  if (extract) qParams.push("extract=true");
  if (overwrite) qParams.push("overwrite=true");
  const qs = qParams.length ? `?${qParams.join("&")}` : "";

  const snippet = `# Python SDK (google-genai)
client.environments.files.upload(
    environment="${cleanEnv}",
    path="${relPath}",
    file="${firstFile}",${extract ? "\n    extract=True," : ""}${overwrite ? "\n    overwrite=True," : ""}
)

# REST API (Environments Upload)
curl -X PUT \\
  "https://generativelanguage.googleapis.com/upload/v1beta/environments/${cleanEnv}/files/${relPath}${qs}" \\
  -H "x-goog-api-key: $GEMINI_API_KEY" \\
  --data-binary @${firstFile}`;

  previewEl.textContent = snippet;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = (err) => reject(err);
    reader.readAsDataURL(file);
  });
}

async function submitUploadToEnvironment() {
  if (!currentSession) return;

  const errBox = document.getElementById("uploadEnvErrorBox");
  const okBox = document.getElementById("uploadEnvSuccessBox");
  const submitBtn = document.getElementById("submitUploadEnvBtn");
  errBox.classList.add("hidden");
  okBox.classList.add("hidden");

  if (!selectedUploadFiles || selectedUploadFiles.length === 0) {
    errBox.textContent = "Selecione pelo menos um arquivo ou pasta para enviar ao ambiente.";
    errBox.classList.remove("hidden");
    return;
  }

  const targetPath = (document.getElementById("uploadTargetPathInput").value || "").trim();
  if (!targetPath) {
    errBox.textContent = "Informe o caminho de destino (path) dentro do ambiente (ex: /workspace/main.py).";
    errBox.classList.remove("hidden");
    return;
  }

  const overwrite = document.getElementById("uploadOverwriteCheckbox")?.checked ?? true;
  const extract = document.getElementById("uploadExtractCheckbox")?.checked ?? false;
  const resumable = document.getElementById("uploadResumableCheckbox")?.checked ?? false;
  const autoProvision = document.getElementById("uploadAutoProvisionToggle")?.checked ?? true;

  const originalBtnHtml = submitBtn.innerHTML;
  submitBtn.disabled = true;
  submitBtn.innerHTML = '<span>⏳</span><span>Enviando para o Ambiente...</span>';

  try {
    const encodedFiles = [];
    for (const f of selectedUploadFiles) {
      const b64 = await fileToBase64(f);
      let relPath = f.webkitRelativePath || f.name;
      // Se for upload de pasta (webkitRelativePath = "minha_pasta/sub/arq.py") e o targetPath já termina com "minha_pasta",
      // removemos o primeiro nível para evitar duplicar "/workspace/minha_pasta/minha_pasta/sub/arq.py"
      if (currentUploadModalMode === "folder" && relPath.includes("/")) {
        const parts = relPath.split("/");
        const topDir = parts[0];
        if (targetPath.replace(/\/+$/, "").endsWith(`/${topDir}`)) {
          relPath = parts.slice(1).join("/");
        }
      }
      encodedFiles.push({
        path: relPath,
        content_b64: b64,
        content_type: f.type || "",
      });
    }

    const res = await fetch(`/api/sessions/${currentSession.id}/environment/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target_path: targetPath,
        overwrite,
        extract,
        resumable,
        auto_provision: autoProvision,
        pack_as_tar_gz: currentUploadModalMode === "folder" || encodedFiles.length > 1,
        files: encodedFiles,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `HTTP ${res.status}`);
    }

    if (data.session) {
      currentSession = data.session;
    }
    syncInputsFromSession();
    await loadSessionsList();

    const envBadge = document.getElementById("uploadModalEnvBadge");
    if (envBadge && data.environment_id) {
      envBadge.textContent = data.environment_id;
      envBadge.className = "font-mono text-xs text-blue-300 bg-blue-950/60 px-2.5 py-1 rounded border border-blue-500/30";
    }

    okBox.innerHTML = `✅ <strong>Upload concluído com sucesso!</strong><br/>` +
      `Ambiente: <code class="font-mono text-emerald-200">${escapeHtml(data.environment_id)}</code><br/>` +
      `Destino: <code class="font-mono text-emerald-200">${escapeHtml(data.upload?.target_path || targetPath)}</code> ` +
      `(${formatBytesSize(data.upload?.size_bytes || 0)})`;
    okBox.classList.remove("hidden");
  } catch (err) {
    errBox.textContent = `❌ Falha no upload para o ambiente: ${err.message}`;
    errBox.classList.remove("hidden");
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerHTML = originalBtnHtml;
  }
}

// ============================================================================
// MODAL EXPLORADOR DE ARQUIVOS DO AMBIENTE (GET /v1beta/environments/{id}/files)
// COM DOWNLOAD INDIVIDUAL DE ARQUIVOS E PASTAS
// ============================================================================

let _inspectedRemoteEnvId = null;

async function openEnvFilesModal(envIdOverride = null) {
  _inspectedRemoteEnvId = envIdOverride
    ? String(envIdOverride).trim().replace(/^environments\//, "")
    : null;
  const modal = document.getElementById("envFilesModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  const filterEl = document.getElementById("envFilesFilterInput");
  if (filterEl) filterEl.value = "";
  const isLocal = !_inspectedRemoteEnvId && currentSession && currentSession.execution_mode === "local";
  const titleEl = document.getElementById("envFilesModalTitle");
  const pathInput = document.getElementById("envFilesPathInput");
  if (_inspectedRemoteEnvId) {
    if (titleEl) titleEl.textContent = `Arquivos no Environment (${_inspectedRemoteEnvId}) — Explorar e Baixar`;
    if (pathInput && (!pathInput.value || pathInput.value === ".")) {
      pathInput.value = "workspace";
    }
  } else if (isLocal) {
    const localDir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || ".";
    if (titleEl) titleEl.textContent = `Arquivos na Máquina Local (${localDir}) — Explorar e Baixar`;
    if (pathInput && (pathInput.value === "workspace" || !pathInput.value)) {
      pathInput.value = ".";
    }
  } else {
    if (titleEl) titleEl.textContent = "Arquivos no Ambiente Sandbox — Explorar e Baixar";
    if (pathInput && pathInput.value === ".") {
      pathInput.value = "workspace";
    }
  }
  await refreshEnvFilesList();
}

function closeEnvFilesModal() {
  _inspectedRemoteEnvId = null;
  const modal = document.getElementById("envFilesModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

function normalizeEnvEntry(item, queriedPath) {
  const base = (queriedPath || "workspace").replace(/^\/+|\/+$/g, "");
  if (typeof item === "string") {
    let clean = item.trim();
    if (clean.includes("/files/")) {
      clean = clean.split("/files/")[1];
    }
    const isDir = clean.endsWith("/");
    return {
      fullPath: clean.replace(/^\/+/, ""),
      displayName: clean,
      isDir,
      sizeStr: "",
    };
  }
  if (!item || typeof item !== "object") {
    return {
      fullPath: String(item),
      displayName: String(item),
      isDir: false,
      sizeStr: "",
    };
  }

  let rawPath = item.path || item.name || item.file_path || "";
  if (rawPath.includes("/files/")) {
    rawPath = rawPath.split("/files/")[1];
  }
  let cleanPath = rawPath.replace(/^\/+/, "");
  if (cleanPath && base && base !== "." && !cleanPath.startsWith(base + "/") && cleanPath !== base && !rawPath.startsWith("/")) {
    cleanPath = `${base}/${cleanPath}`;
  }

  const rawType = String(item.type || item.file_type || "").toLowerCase();
  const rawMime = String(item.mimeType || item.mime_type || "").toLowerCase();
  const isDir =
    rawType === "directory" ||
    rawType === "dir" ||
    rawType === "folder" ||
    item.is_dir === true ||
    item.isDirectory === true ||
    rawMime === "inode/directory" ||
    rawPath.endsWith("/");

  const rawSize = item.size !== undefined ? item.size : (item.size_bytes !== undefined ? item.size_bytes : item.sizeBytes);
  const sizeStr = rawSize !== undefined && rawSize !== null && !isDir ? formatBytesSize(rawSize) : "";

  return {
    fullPath: rawPath || cleanPath || base,
    displayName: item.name || cleanPath || rawPath || JSON.stringify(item),
    isDir,
    sizeStr,
  };
}

function navigateEnvFolder(folderPath) {
  const input = document.getElementById("envFilesPathInput");
  if (!input) return;
  const isLocal = currentSession && currentSession.execution_mode === "local";
  if (isLocal) {
    input.value = folderPath || ".";
  } else {
    input.value = (folderPath || "workspace").replace(/^\/+|\/+$/g, "") || "workspace";
  }
  refreshEnvFilesList();
}

function navigateEnvParentFolder() {
  const input = document.getElementById("envFilesPathInput");
  if (!input) return;
  const isLocal = currentSession && currentSession.execution_mode === "local";
  if (isLocal) {
    const current = (input.value || ".").replace(/[\\/]+$/, "");
    if (!current || current === "." || current === "/") {
      input.value = "..";
    } else {
      const sep = current.includes("\\") ? "\\" : "/";
      const parts = current.split(/[\\/]/);
      parts.pop();
      input.value = parts.join(sep) || ".";
    }
    refreshEnvFilesList();
    return;
  }
  const current = (input.value || "workspace").replace(/^\/+|\/+$/g, "");
  if (!current || !current.includes("/")) {
    input.value = "workspace";
  } else {
    const parts = current.split("/");
    parts.pop();
    input.value = parts.join("/") || "workspace";
  }
  refreshEnvFilesList();
}

function filterEnvFilesRenderedList() {
  const query = (document.getElementById("envFilesFilterInput")?.value || "").trim().toLowerCase();
  const rows = document.querySelectorAll("#envFilesListContainer .env-file-row");
  let visibleCount = 0;
  rows.forEach((row) => {
    const pathAttr = (row.getAttribute("data-filepath") || "").toLowerCase();
    if (!query || pathAttr.includes(query)) {
      row.classList.remove("hidden");
      row.classList.add("flex");
      visibleCount++;
    } else {
      row.classList.add("hidden");
      row.classList.remove("flex");
    }
  });
  const countEl = document.getElementById("envFilesVisibleCount");
  if (countEl) {
    countEl.textContent = `${visibleCount} item(ns)`;
  }
}

async function copyEnvFilePath(filePath, btnEl) {
  const isLocal = currentSession && currentSession.execution_mode === "local";
  const formatted = isLocal ? filePath : (filePath.startsWith("/") ? filePath : `/${filePath}`);
  try {
    await navigator.clipboard.writeText(formatted);
    if (btnEl) {
      const orig = btnEl.innerHTML;
      btnEl.innerHTML = "✅ Copiado";
      setTimeout(() => {
        btnEl.innerHTML = orig;
      }, 1500);
    }
  } catch (err) {
    console.error("Erro ao copiar caminho:", err);
  }
}

function downloadCurrentEnvFolder() {
  const pathVal = (document.getElementById("envFilesPathInput")?.value || "workspace").trim();
  downloadSpecificEnvFile(pathVal, null);
}

async function downloadSpecificEnvFile(filePath, btnEl = null) {
  const isLocal = !_inspectedRemoteEnvId && currentSession && currentSession.execution_mode === "local";
  const envInput = document.getElementById("environmentIdInput");
  let targetEnv = _inspectedRemoteEnvId || (envInput?.value || (currentSession && currentSession.environment_id) || "").trim();
  if (isLocal && !targetEnv.startsWith("local:")) {
    const localDir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || ".";
    targetEnv = `local:${localDir}`;
  }

  if (!isLocal && (!targetEnv || targetEnv === "remote")) {
    alert("⚠️ Nenhum environment_id ativo nesta sessão para baixar arquivos.");
    return;
  }

  const cleanPath = isLocal ? (filePath || "").trim() : (filePath || "").trim().replace(/^\/+/, "");
  const origHtml = btnEl ? btnEl.innerHTML : "";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = "⏳ Baixando...";
  }

  try {
    const qs = cleanPath ? `?${new URLSearchParams({ path: cleanPath }).toString()}` : "";
    const url = (!_inspectedRemoteEnvId && currentSession && currentSession.id)
      ? `/api/sessions/${currentSession.id}/environment/download${qs}`
      : `/api/environments/${encodeURIComponent(targetEnv)}/download${qs}`;

    const resp = await fetchWithRetry(url, {}, 2);
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ detail: "Erro desconhecido ao baixar arquivo." }));
      throw new Error(err.detail || `HTTP ${resp.status}`);
    }

    const blob = await resp.blob();
    const disposition = resp.headers.get("content-disposition") || "";
    let filename = cleanPath ? cleanPath.split(/[\\/]/).filter(Boolean).pop() : `environment.tar.gz`;

    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match && utf8Match[1]) {
      try {
        filename = decodeURIComponent(utf8Match[1].trim());
      } catch (_) {}
    } else if (disposition.includes("filename=")) {
      const match = disposition.match(/filename=["']?([^"';]+)["']?/i);
      if (match && match[1]) {
        filename = match[1].trim();
      }
    }

    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = downloadUrl;
    a.download = filename || "arquivo";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(downloadUrl);

    if (btnEl) {
      btnEl.innerHTML = "✅ Baixado!";
      setTimeout(() => {
        btnEl.disabled = false;
        btnEl.innerHTML = origHtml;
      }, 1800);
      return;
    }
  } catch (err) {
    alert(`❌ Falha ao baixar '${cleanPath || targetEnv}':\n${err.message}`);
  }

  if (btnEl) {
    btnEl.disabled = false;
    btnEl.innerHTML = origHtml;
  }
}

async function refreshEnvFilesList() {
  const container = document.getElementById("envFilesListContainer");
  if (!container) return;

  const isLocal = !_inspectedRemoteEnvId && currentSession && currentSession.execution_mode === "local";
  const localDir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || ".";
  let envId = _inspectedRemoteEnvId || (document.getElementById("environmentIdInput").value || "").trim();
  if (isLocal) {
    envId = `local:${localDir}`;
  }

  const pathVal = (document.getElementById("envFilesPathInput")?.value || (isLocal ? "." : "workspace")).trim();
  const recursive = document.getElementById("envFilesRecursiveCheckbox")?.checked ?? true;

  if (!isLocal && (!envId || envId === "remote")) {
    const uploaded = (currentSession && Array.isArray(currentSession.uploaded_files))
      ? currentSession.uploaded_files
      : [];
    container.innerHTML = `
      <div class="p-4 text-xs text-amber-300 bg-amber-950/30 border border-amber-500/30 rounded-lg space-y-2">
        <p class="font-semibold">⚠️ O ambiente desta sessão ainda está como <code>remote</code> (não provisionado).</p>
        <p class="text-gray-300">Clique em <strong>"⚡ Provisionar"</strong>, <strong>"⬆️ Upload de Arquivo/Pasta"</strong>, mude a chave seletora para <strong>"💻 Máquina Local"</strong> ou envie uma mensagem no chat.</p>
        ${uploaded.length > 0 ? `<p class="text-blue-300">Registros de uploads na sessão: ${uploaded.length}</p>` : ""}
      </div>
    `;
    return;
  }

  container.innerHTML = `<div class="text-xs text-gray-400 py-8 text-center">⏳ Consultando arquivos de <code>${escapeHtml(envId)}</code> (${escapeHtml(pathVal)})...</div>`;

  try {
    const qs = new URLSearchParams({ path: pathVal, recursive: String(recursive) }).toString();
    const url = (!_inspectedRemoteEnvId && currentSession && currentSession.id)
      ? `/api/sessions/${currentSession.id}/environment/files?${qs}`
      : `/api/environments/${encodeURIComponent(envId)}/files?${qs}`;

    const res = await fetchWithRetry(url, {}, 2);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `HTTP ${res.status}`);
    }

    const apiData = data.data || {};
    let filesArr = null;
    if (Array.isArray(apiData)) {
      filesArr = apiData;
    } else if (Array.isArray(apiData.files)) {
      filesArr = apiData.files;
    } else if (Array.isArray(apiData.entries)) {
      filesArr = apiData.entries;
    } else if (Array.isArray(apiData.items)) {
      filesArr = apiData.items;
    }

    let html = "";
    if (filesArr && filesArr.length > 0) {
      const entries = filesArr.map((item) => normalizeEnvEntry(item, pathVal));
      const resolvedHeader = apiData.resolved_path || pathVal;
      html += `
        <div class="flex items-center justify-between text-[11px] text-gray-400 pb-1.5 mb-1.5 border-b border-studio-border">
          <span>Caminho consultado: <code class="${isLocal ? "text-emerald-300" : "text-purple-300"}">${escapeHtml(resolvedHeader)}</code></span>
          <span id="envFilesVisibleCount">${entries.length} item(ns)</span>
        </div>
        <div class="space-y-1.5">
      `;
      for (const entry of entries) {
        const safePathAttr = escapeJsAttr(entry.fullPath);
        if (entry.isDir) {
          html += `
            <div data-filepath="${escapeHtml(entry.fullPath)}" class="env-file-row flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-studio-card hover:bg-gray-800/80 border border-studio-border text-xs font-mono transition">
              <button
                type="button"
                onclick="navigateEnvFolder(${safePathAttr})"
                class="flex items-center gap-2 text-left text-amber-200 hover:text-amber-100 truncate min-w-0 flex-1"
                title="Clique para abrir esta pasta"
              >
                <span class="shrink-0">📁</span>
                <span class="truncate">${escapeHtml(entry.displayName)}</span>
              </button>
              <div class="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onclick="navigateEnvFolder(${safePathAttr})"
                  class="px-2 py-1 rounded bg-purple-600/20 hover:bg-purple-600/35 text-purple-200 border border-purple-500/30 text-[10px]"
                  title="Abrir pasta"
                >
                  📂 Abrir
                </button>
                <button
                  type="button"
                  onclick="downloadSpecificEnvFile(${safePathAttr}, this)"
                  class="px-2 py-1 rounded bg-blue-600/20 hover:bg-blue-600/35 text-blue-200 border border-blue-500/30 text-[10px]"
                  title="Baixar pasta como .tar.gz"
                >
                  ⬇️ .tar.gz
                </button>
              </div>
            </div>
          `;
        } else {
          html += `
            <div data-filepath="${escapeHtml(entry.fullPath)}" class="env-file-row flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-studio-card hover:bg-gray-800/80 border border-studio-border text-xs font-mono transition">
              <div class="flex items-center gap-2 min-w-0 flex-1">
                <span class="shrink-0">📄</span>
                <span class="text-gray-100 truncate" title="${escapeHtml(entry.fullPath)}">${escapeHtml(entry.displayName)}</span>
                ${entry.sizeStr ? `<span class="text-gray-500 text-[10px] shrink-0">(${escapeHtml(entry.sizeStr)})</span>` : ""}
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onclick="copyEnvFilePath(${safePathAttr}, this)"
                  class="px-2 py-1 rounded bg-studio-bg hover:bg-gray-700 text-gray-300 border border-studio-border text-[10px]"
                  title="Copiar caminho completo do arquivo"
                >
                  📋 Caminho
                </button>
                <button
                  type="button"
                  onclick="downloadSpecificEnvFile(${safePathAttr}, this)"
                  class="px-2.5 py-1 rounded bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/40 font-semibold text-[10px] transition"
                  title="Baixar este arquivo"
                >
                  ⬇️ Baixar
                </button>
              </div>
            </div>
          `;
        }
      }
      html += `</div>`;
    } else {
      html += `<pre class="text-xs font-mono text-gray-200 whitespace-pre-wrap">${escapeHtml(JSON.stringify(apiData, null, 2))}</pre>`;
    }

    container.innerHTML = html;
    filterEnvFilesRenderedList();
  } catch (err) {
    const uploaded = (currentSession && Array.isArray(currentSession.uploaded_files))
      ? currentSession.uploaded_files
      : [];
    container.innerHTML = `
      <div class="p-3 text-xs text-red-300 bg-red-950/30 border border-red-500/30 rounded-lg space-y-2">
        <div>❌ Erro ao consultar arquivos do ambiente: ${escapeHtml(err.message)}</div>
        ${uploaded.length > 0 ? `
          <div class="pt-2 border-t border-red-500/20 text-gray-300">
            <div class="font-semibold text-blue-300 mb-1">Histórico de Uploads registrados nesta sessão:</div>
            ${uploaded.map(u => `
              <div class="flex items-center justify-between py-1 font-mono text-[11px]">
                <span>• ${escapeHtml(u.target_path)} (${formatBytesSize(u.size_bytes || 0)})</span>
                <button
                  type="button"
                  onclick="downloadSpecificEnvFile(${escapeJsAttr(u.target_path)}, this)"
                  class="px-2 py-0.5 rounded bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/40 text-[10px]"
                >
                  ⬇️ Baixar
                </button>
              </div>
            `).join("")}
          </div>
        ` : ""}
      </div>
    `;
  }
}

// ============================================================================
// MODAL 7: TERMINAL LOCAL & SUPPORTED TOOLS (MÁQUINA LOCAL)
// ============================================================================
function openLocalTerminalModal() {
  const localDir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || ".";
  const badge = document.getElementById("localModalWorkdirBadge");
  if (badge) badge.textContent = localDir;
  const cliCmd = document.getElementById("localModalCliCmd");
  if (cliCmd) {
    cliCmd.textContent = `python run.py --cli --workdir "${localDir}"`;
  }
  const modal = document.getElementById("localTerminalModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  document.getElementById("localBashCmdInput")?.focus();
}

function closeLocalTerminalModal() {
  const modal = document.getElementById("localTerminalModal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

async function runDirectLocalBash() {
  const cmdInput = document.getElementById("localBashCmdInput");
  const outBox = document.getElementById("localBashOutputBox");
  const btn = document.getElementById("runLocalBashBtn");
  const cmd = (cmdInput?.value || "").trim();
  if (!cmd) return;

  const localDir = document.getElementById("localWorkdirInput")?.value?.trim() || defaultLocalWorkdir || ".";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ Executando...";
  }
  if (outBox) {
    outBox.textContent = `$ ${cmd}\n(Executando em ${localDir}...)`;
  }

  try {
    const res = await fetch("/api/local/tool", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tool_name: "execute_bash",
        workdir: localDir,
        arguments: { command: cmd, cwd: localDir },
      }),
    });
    const data = await res.json();
    const r = data.result || {};
    const stdout = r.stdout || "";
    const stderr = r.stderr || "";
    const code = r.exit_code !== undefined ? r.exit_code : "?";
    if (outBox) {
      outBox.textContent = `$ ${cmd}\n[cwd: ${r.cwd || localDir} | exit_code: ${code}]\n\n${stdout}${stderr ? `\n[stderr]:\n${stderr}` : ""}`;
    }
  } catch (err) {
    if (outBox) {
      outBox.textContent = `❌ Erro ao executar comando local: ${err.message}`;
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "▶️ Executar no Terminal Local";
    }
  }
}





// =========================================================================
// GERENCIADOR DE ENVIRONMENTS NA NUVEM (QUOTA)
// =========================================================================
let _remoteEnvironmentsCache = [];
let _selectedRemoteEnvIds = new Set();

function _formatEnvBytes(bytes) {
  const b = Number(bytes || 0);
  if (b <= 0) return "0 B";
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (b >= gb) return `${(b / gb).toFixed(2)} GB`;
  if (b >= mb) return `${(b / mb).toFixed(2)} MB`;
  if (b >= kb) return `${(b / kb).toFixed(1)} KB`;
  return `${b} B`;
}

function openEnvironmentsModal() {
  const modal = document.getElementById("environmentsModal");
  if (!modal) return;
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  refreshEnvironmentsManager();
}

function closeEnvironmentsModal() {
  const modal = document.getElementById("environmentsModal");
  if (!modal) return;
  modal.classList.add("hidden");
  modal.classList.remove("flex");
}

function _updateBulkDeleteEnvButton() {
  const btn = document.getElementById("bulkDeleteEnvsBtn");
  if (!btn) return;
  const count = _selectedRemoteEnvIds.size;
  if (count > 0) {
    let totalBytes = 0;
    for (const env of _remoteEnvironmentsCache) {
      if (_selectedRemoteEnvIds.has(env.id)) {
        totalBytes += Number(env.size_bytes || 0);
      }
    }
    btn.classList.remove("hidden");
    btn.textContent = `🗑️ Excluir Selecionados (${count} • ${_formatEnvBytes(totalBytes)})`;
  } else {
    btn.classList.add("hidden");
  }
}

function toggleRemoteEnvSelection(envId, checked) {
  if (checked) {
    _selectedRemoteEnvIds.add(envId);
  } else {
    _selectedRemoteEnvIds.delete(envId);
  }
  _updateBulkDeleteEnvButton();
}

function selectEnvironmentsPreset(preset) {
  const activeEnv = (document.getElementById("environmentIdInput")?.value || "").trim().replace(/^environments\//, "");
  _selectedRemoteEnvIds.clear();
  if (preset === "empty") {
    for (const env of _remoteEnvironmentsCache) {
      if (Number(env.size_bytes || 0) === 0 && env.id !== activeEnv) {
        _selectedRemoteEnvIds.add(env.id);
      }
    }
  } else if (preset === "unlinked") {
    for (const env of _remoteEnvironmentsCache) {
      if (!env.linked_sessions || env.linked_sessions.length === 0) {
        _selectedRemoteEnvIds.add(env.id);
      }
    }
  } else if (preset === "all_except_current") {
    for (const env of _remoteEnvironmentsCache) {
      if (env.id !== activeEnv) {
        _selectedRemoteEnvIds.add(env.id);
      }
    }
  }
  renderRemoteEnvironmentsList();
}

function renderRemoteEnvironmentsList() {
  const listBox = document.getElementById("envManagerListBox");
  const summaryEl = document.getElementById("envManagerSummary");
  if (!listBox) return;

  const activeEnv = (document.getElementById("environmentIdInput")?.value || "").trim().replace(/^environments\//, "");
  const totalBytes = _remoteEnvironmentsCache.reduce((acc, e) => acc + Number(e.size_bytes || 0), 0);
  if (summaryEl) {
    summaryEl.textContent = `${_remoteEnvironmentsCache.length} environment(s) • ${_formatEnvBytes(totalBytes)}`;
  }

  if (!_remoteEnvironmentsCache.length) {
    listBox.innerHTML = `<div class="text-gray-400 py-4 text-center">Nenhum environment encontrado na nuvem para esta API Key.</div>`;
    _updateBulkDeleteEnvButton();
    return;
  }

  listBox.innerHTML = _remoteEnvironmentsCache.map((env) => {
    const isChecked = _selectedRemoteEnvIds.has(env.id);
    const isCurrent = activeEnv && env.id === activeEnv;
    const linked = env.linked_sessions || [];
    const badge = isCurrent
      ? `<span class="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-semibold">Atual</span>`
      : (linked.length > 0
          ? `<span class="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 text-[10px] font-semibold">Em uso (${linked.length})</span>`
          : "");
    const safeId = escapeHtml(env.id);
    const dateTxt = escapeHtml(env.last_accessed || env.created || "");
    const srcTxt = escapeHtml(env.sources_summary || "");
    return `
      <div class="flex items-center gap-3 bg-studio-bg border border-studio-border rounded-xl p-3">
        <input type="checkbox" class="accent-red-500 rounded" ${isChecked ? "checked" : ""} onchange="toggleRemoteEnvSelection('${safeId}', this.checked)" />
        <div class="flex-1 min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="font-mono text-xs ${isCurrent ? "text-emerald-300" : "text-white"} truncate">${safeId}</span>
            ${badge}
          </div>
          <div class="text-[11px] text-gray-400 mt-0.5">
            ${_formatEnvBytes(env.size_bytes)} • ${env.file_count || 0} arq. • ${escapeHtml(env.status || "active")}
            ${dateTxt ? ` • Acesso: ${dateTxt}` : ""}
          </div>
          ${srcTxt ? `<div class="text-[10px] text-sky-300 truncate mt-0.5">${srcTxt}</div>` : ""}
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          ${!isCurrent ? `<button onclick="useRemoteEnvironmentForCurrentSession('${safeId}')" class="px-2 py-1 rounded bg-studio-card hover:bg-gray-800 border border-studio-border text-[11px] text-sky-300">Usar</button>` : ""}
          <button onclick="openEnvFilesModal('${safeId}')" title="Explorar arquivos do environment" class="px-2 py-1 rounded bg-studio-card hover:bg-gray-800 border border-studio-border text-[11px] text-sky-300">📂</button>
          <button onclick="deleteSingleRemoteEnvironment('${safeId}')" class="px-2 py-1 rounded bg-red-600/20 hover:bg-red-600/40 border border-red-500/40 text-[11px] text-red-300">Excluir</button>
        </div>
      </div>
    `;
  }).join("");

  _updateBulkDeleteEnvButton();
}

async function refreshEnvironmentsManager() {
  const errBox = document.getElementById("envManagerErrorBox");
  const listBox = document.getElementById("envManagerListBox");
  const summaryEl = document.getElementById("envManagerSummary");
  if (errBox) {
    errBox.classList.add("hidden");
    errBox.textContent = "";
  }
  if (summaryEl) summaryEl.textContent = "Carregando environments da nuvem...";
  if (listBox) listBox.innerHTML = `<div class="text-gray-400 py-4 text-center">Consultando Environments API...</div>`;

  try {
    const apiKey = typeof getActiveApiKey === "function" ? getActiveApiKey() : "";
    const qs = apiKey ? `?api_key=${encodeURIComponent(apiKey)}` : "";
    const data = await apiFetch(`/api/environments${qs}`);
    _remoteEnvironmentsCache = data.environments || [];
    const validIds = new Set(_remoteEnvironmentsCache.map((e) => e.id));
    _selectedRemoteEnvIds = new Set([..._selectedRemoteEnvIds].filter((id) => validIds.has(id)));
    renderRemoteEnvironmentsList();
  } catch (err) {
    if (errBox) {
      errBox.textContent = `❌ ${err.message}`;
      errBox.classList.remove("hidden");
    }
    if (listBox) listBox.innerHTML = "";
  }
}

async function deleteSingleRemoteEnvironment(envId) {
  const env = _remoteEnvironmentsCache.find((e) => e.id === envId);
  const sizeTxt = env ? ` (${_formatEnvBytes(env.size_bytes)})` : "";
  if (!confirm(`Excluir permanentemente o environment ${envId}${sizeTxt}?`)) return;
  await _executeBulkDeleteEnvironments([envId]);
}

async function deleteSelectedEnvironments() {
  const ids = [..._selectedRemoteEnvIds];
  if (!ids.length) return;
  if (!confirm(`Excluir permanentemente ${ids.length} environment(s) selecionado(s)? Esta ação não pode ser desfeita.`)) return;
  await _executeBulkDeleteEnvironments(ids);
}

async function _executeBulkDeleteEnvironments(ids) {
  const errBox = document.getElementById("envManagerErrorBox");
  if (errBox) {
    errBox.classList.add("hidden");
    errBox.textContent = "";
  }
  try {
    const apiKey = typeof getActiveApiKey === "function" ? getActiveApiKey() : "";
    const res = await apiFetch("/api/environments/bulk-delete", {
      method: "POST",
      body: JSON.stringify({ environment_ids: ids, api_key: apiKey || undefined }),
    });
    for (const did of (res.deleted_ids || [])) {
      _selectedRemoteEnvIds.delete(did);
    }
    if (res.errors && res.errors.length && errBox) {
      errBox.textContent = `⚠️ ${res.deleted_count} excluído(s), ${res.errors.length} falha(s): ${res.errors[0].error}`;
      errBox.classList.remove("hidden");
    }
    await refreshEnvironmentsManager();
    if (typeof loadSessions === "function") {
      await loadSessions();
    }
  } catch (err) {
    if (errBox) {
      errBox.textContent = `❌ ${err.message}`;
      errBox.classList.remove("hidden");
    }
  }
}

async function useRemoteEnvironmentForCurrentSession(envId) {
  const input = document.getElementById("environmentIdInput");
  if (input) {
    input.value = envId;
    if (typeof saveSessionSettings === "function") {
      await saveSessionSettings();
    }
  }
  renderRemoteEnvironmentsList();
}
