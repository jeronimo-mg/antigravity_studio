package com.antigravity.studio.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.core.content.FileProvider
import androidx.documentfile.provider.DocumentFile
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.antigravity.studio.data.local.LocalAndroidAgent
import com.antigravity.studio.data.local.StudioRepository
import com.antigravity.studio.data.model.EnvFileEntry
import com.antigravity.studio.data.model.RemoteEnvironmentInfo
import com.antigravity.studio.data.model.SessionModel
import com.antigravity.studio.data.model.SourceItem
import com.antigravity.studio.data.model.UploadedFileRecord
import com.antigravity.studio.data.model.nowIso
import com.antigravity.studio.data.remote.InteractionsClient
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File

enum class SessionSortOrder(val key: String, val label: String) {
    LAST_INTERACTION_DESC("last_interaction_desc", "Última interação"),
    UPDATED_DESC("updated_desc", "Última atualização"),
    CREATED_DESC("created_desc", "Criação (recente)"),
    CREATED_ASC("created_asc", "Criação (antiga)"),
    TITLE_ASC("title_asc", "Título (A → Z)"),
    TURNS_DESC("turns_desc", "Mais turnos");

    companion object {
        fun fromKey(key: String?): SessionSortOrder =
            entries.firstOrNull { it.key == key } ?: LAST_INTERACTION_DESC
    }
}

data class StudioUiState(
    val apiKey: String = "",
    val hasApiKey: Boolean = false,
    val maskedApiKey: String = "",
    val sessions: List<SessionModel> = emptyList(),
    val sessionSortOrder: SessionSortOrder = SessionSortOrder.LAST_INTERACTION_DESC,
    val activeSession: SessionModel? = null,
    val customPrevInteractionId: String? = null,
    val backgroundMode: Boolean = true,
    val isSending: Boolean = false,
    val isImporting: Boolean = false,
    val isSyncing: Boolean = false,
    val isUploading: Boolean = false,
    val isListingFiles: Boolean = false,
    val isDownloadingSnapshot: Boolean = false,
    val envCurrentPath: String = "workspace",
    val envFiles: List<EnvFileEntry> = emptyList(),
    val remoteEnvironments: List<RemoteEnvironmentInfo> = emptyList(),
    val isLoadingEnvironments: Boolean = false,
    val isDeletingEnvironments: Boolean = false,
    val statusMessage: String? = null,
    val errorMessage: String? = null
) {
    val effectivePreviousInteractionId: String
        get() = customPrevInteractionId ?: activeSession?.lastInteractionId.orEmpty()
}

class StudioViewModel(
    private val repository: StudioRepository
) : ViewModel() {

    private val _uiState = MutableStateFlow(StudioUiState())
    val uiState: StateFlow<StudioUiState> = _uiState.asStateFlow()

    private var pollingJob: Job? = null

    init {
        viewModelScope.launch {
            val savedKey = repository.getApiKey()
            val savedSort = SessionSortOrder.fromKey(repository.getSessionSortOrder())
            _uiState.update { it.copy(sessionSortOrder = savedSort) }
            updateKeyState(savedKey)
            refreshSessions(selectFirstIfNone = true)
            if (savedKey.isNotBlank()) {
                syncSessionsWithCloud(silent = true)
            }
        }
    }

    fun setSessionSortOrder(order: SessionSortOrder) {
        _uiState.update { it.copy(sessionSortOrder = order) }
        viewModelScope.launch {
            repository.setSessionSortOrder(order.key)
        }
    }

    private fun updateKeyState(key: String) {
        val clean = key.trim()
        val masked = if (clean.length > 8) {
            "${clean.take(4)}...${clean.takeLast(4)}"
        } else if (clean.isNotEmpty()) {
            "configurada"
        } else {
            ""
        }
        _uiState.update {
            it.copy(
                apiKey = clean,
                hasApiKey = clean.isNotEmpty(),
                maskedApiKey = masked
            )
        }
    }

    fun saveApiKey(newKey: String) {
        viewModelScope.launch {
            repository.setApiKey(newKey)
            updateKeyState(newKey)
            showStatus("Chave de API salva no banco SQLite local!")
            if (newKey.trim().isNotBlank()) {
                syncSessionsWithCloud(silent = true)
            }
        }
    }

    private fun pushSessionToCloudBg(sessionId: String) {
        val key = _uiState.value.apiKey
        if (key.isBlank() || sessionId.isBlank()) return
        viewModelScope.launch {
            try {
                val sess = repository.getSession(sessionId) ?: return@launch
                InteractionsClient.pushSessionToFilesApi(sess, key)
            } catch (_: Exception) {
            }
        }
    }

    private fun mergeUploadedFiles(
        localUploads: List<UploadedFileRecord>,
        remoteUploads: List<UploadedFileRecord>
    ): List<UploadedFileRecord> {
        val merged = mutableListOf<UploadedFileRecord>()
        val seenPaths = mutableSetOf<String>()
        for (uf in (localUploads + remoteUploads)) {
            val tp = uf.targetPath.trim()
            if (tp.isNotEmpty() && seenPaths.add(tp)) {
                merged.add(uf)
            }
        }
        return merged
    }

    fun syncSessionsWithCloud(silent: Boolean = false) {
        val apiKey = _uiState.value.apiKey
        if (apiKey.isBlank()) {
            if (!silent) {
                showError("Configure sua Gemini API Key para sincronizar na nuvem.")
            }
            return
        }
        if (_uiState.value.isSyncing) return

        viewModelScope.launch {
            _uiState.update { it.copy(isSyncing = true, errorMessage = if (silent) it.errorMessage else null) }
            try {
                val remoteItems = InteractionsClient.listSyncedSessionsFromFilesApi(apiKey)
                val remoteById = remoteItems.associateBy { it.id }

                var pulled = 0
                var updatedCount = 0
                var pushed = 0

                // 1. PULL: aplica sessões da nuvem no banco local
                for ((sid, rmeta) in remoteById) {
                    val local = repository.getSession(sid)
                    if (local == null) {
                        repository.createSession(
                            title = rmeta.title,
                            mode = rmeta.mode,
                            agentName = rmeta.agentName,
                            modelName = rmeta.modelName,
                            environmentId = rmeta.environmentId,
                            lastInteractionId = rmeta.lastInteractionId,
                            uploadedFiles = rmeta.uploadedFiles,
                            customId = sid,
                            customUpdatedAt = rmeta.updatedAt
                        )
                        if (rmeta.lastInteractionId.isNotBlank()) {
                            try {
                                populateChainIntoSession(sid, rmeta.lastInteractionId, apiKey)
                            } catch (_: Exception) {
                            }
                        }
                        pulled++
                    } else {
                        val existingTurnIds = local.turns.map { it.interactionId }.toSet()
                        val rLast = rmeta.lastInteractionId.trim()
                        val lLast = local.lastInteractionId.trim()
                        val rEnv = InteractionsClient.cleanEnvironmentId(rmeta.environmentId)
                        val lEnv = InteractionsClient.cleanEnvironmentId(local.environmentId)
                        val mergedUploads = mergeUploadedFiles(local.uploadedFiles, rmeta.uploadedFiles)
                        val uploadsChanged = mergedUploads.size != local.uploadedFiles.size

                        if (rLast.isNotBlank() && ((rLast != lLast && rLast !in existingTurnIds) || local.turns.isEmpty())) {
                            repository.updateSession(
                                sessionId = sid,
                                title = if (local.title in listOf("Nova Conversa Antigravity", "Nova Conversa")) rmeta.title else null,
                                environmentId = rEnv.ifBlank { lEnv }.takeIf { it.isNotBlank() },
                                lastInteractionId = rLast,
                                uploadedFiles = if (uploadsChanged) mergedUploads else null
                            )
                            try {
                                populateChainIntoSession(sid, rLast, apiKey)
                            } catch (_: Exception) {
                            }
                            updatedCount++
                        } else if ((rEnv.isNotBlank() && lEnv.isBlank()) || uploadsChanged) {
                            repository.updateSession(
                                sessionId = sid,
                                environmentId = rEnv.ifBlank { lEnv }.takeIf { it.isNotBlank() },
                                uploadedFiles = if (uploadsChanged) mergedUploads else null
                            )
                            updatedCount++
                        }
                    }
                }

                // 2. PUSH + AUTO-RENOVAÇÃO DE TTL (48h): envia sessões locais mais novas ou próximas de expirar
                val allLocal = repository.listSessions()
                for (ls in allLocal) {
                    val sid = ls.id
                    val lLast = ls.lastInteractionId.trim()
                    val lEnv = InteractionsClient.cleanEnvironmentId(ls.environmentId)
                    val lTc = ls.turnCount.coerceAtLeast(0)
                    if (lLast.isBlank() && lEnv.isBlank() && lTc == 0 && ls.uploadedFiles.isEmpty()) continue

                    val rmeta = remoteById[sid]
                    val rTc = rmeta?.turnCount ?: 0
                    // Trava anti-regressão: não sobrescreve se a nuvem tiver mais turnos que o local
                    if (rmeta != null && rTc > lTc && rmeta.lastInteractionId.isNotBlank()) continue

                    val rUploadPaths = rmeta?.uploadedFiles?.map { it.targetPath.trim() }?.toSet() ?: emptySet()
                    val lUploadPaths = ls.uploadedFiles.map { it.targetPath.trim() }.filter { it.isNotEmpty() }.toSet()
                    val hasNewUploads = (lUploadPaths - rUploadPaths).isNotEmpty()
                    val needsTtlRenewal = rmeta?.needsTtlRenewal == true

                    val needsPush = rmeta == null ||
                        (lLast.isNotBlank() && lLast != rmeta.lastInteractionId.trim()) ||
                        (lEnv.isNotBlank() && lEnv != InteractionsClient.cleanEnvironmentId(rmeta.environmentId)) ||
                        ls.title.trim().take(56) != rmeta.title.trim().take(56) ||
                        lTc > rTc ||
                        hasNewUploads ||
                        needsTtlRenewal

                    if (needsPush) {
                        val fullLocal = repository.getSession(sid) ?: ls
                        if (InteractionsClient.pushSessionToFilesApi(fullLocal, apiKey)) {
                            pushed++
                        }
                    }
                }

                val finalSessions = repository.listSessions()
                val curActiveId = _uiState.value.activeSession?.id
                val refreshedActive = curActiveId?.let { repository.getSession(it) }
                    ?: finalSessions.firstOrNull()?.let { repository.getSession(it.id) }

                _uiState.update {
                    it.copy(
                        isSyncing = false,
                        sessions = finalSessions,
                        activeSession = refreshedActive,
                        statusMessage = if (!silent || pulled > 0 || updatedCount > 0) {
                            "☁️ Nuvem sincronizada: +$pulled nova(s), $updatedCount atualizada(s), $pushed enviada(s)!"
                        } else {
                            it.statusMessage
                        }
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isSyncing = false,
                        errorMessage = if (!silent) (e.message ?: "Erro ao sincronizar na nuvem.") else it.errorMessage
                    )
                }
            }
        }
    }

    fun clearMessages() {
        _uiState.update { it.copy(statusMessage = null, errorMessage = null) }
    }

    fun showStatus(msg: String) {
        _uiState.update { it.copy(statusMessage = msg, errorMessage = null) }
    }

    fun showError(err: String) {
        _uiState.update { it.copy(errorMessage = err, statusMessage = null) }
    }

    fun setBackgroundMode(enabled: Boolean) {
        _uiState.update { it.copy(backgroundMode = enabled) }
    }

    fun setCustomPrevInteractionId(interactionId: String?) {
        _uiState.update { it.copy(customPrevInteractionId = interactionId?.trim()) }
    }

    suspend fun refreshSessions(selectFirstIfNone: Boolean = false) {
        val list = repository.listSessions()
        val currentActiveId = _uiState.value.activeSession?.id
        val active = when {
            currentActiveId != null -> repository.getSession(currentActiveId) ?: list.firstOrNull()?.let { repository.getSession(it.id) }
            selectFirstIfNone && list.isNotEmpty() -> repository.getSession(list.first().id)
            selectFirstIfNone && list.isEmpty() -> repository.createSession()
            else -> null
        }
        val finalList = if (list.isEmpty() && active != null) repository.listSessions() else list
        _uiState.update {
            it.copy(
                sessions = finalList,
                activeSession = active
            )
        }
        checkAndStartPollingIfNeeded(active)
    }

    fun selectSession(sessionId: String) {
        viewModelScope.launch {
            val full = repository.getSession(sessionId) ?: return@launch
            _uiState.update {
                it.copy(
                    activeSession = full,
                    customPrevInteractionId = null,
                    envFiles = emptyList()
                )
            }
            checkAndStartPollingIfNeeded(full)
        }
    }

    fun createNewSession(
        title: String = "Nova Conversa Antigravity",
        mode: String = "agent",
        agentName: String = "antigravity-preview-09-2026",
        modelName: String = "gemini-4-argon",
        environmentId: String = ""
    ) {
        viewModelScope.launch {
            val created = repository.createSession(
                title = title,
                mode = mode,
                agentName = agentName,
                modelName = modelName,
                environmentId = environmentId
            )
            val all = repository.listSessions()
            _uiState.update {
                it.copy(
                    sessions = all,
                    activeSession = created,
                    customPrevInteractionId = null,
                    envFiles = emptyList()
                )
            }
        }
    }

    private fun resolveNextSessionTitle(
        session: SessionModel,
        userPrompt: String = "",
        outputText: String = "",
        agentProposedTitle: String? = null
    ): String? {
        if (session.titleLockedByUser) return null
        val curTitle = session.title.trim()
        val proposed = agentProposedTitle?.trim().orEmpty()
        if (proposed.isNotEmpty() && proposed != curTitle) return proposed
        if (InteractionsClient.isDefaultSessionTitle(curTitle) || outputText.trim().isNotEmpty()) {
            val synthesized = InteractionsClient.synthesizeAgentSessionTitle(
                userPrompt = userPrompt,
                outputText = outputText,
                currentTitle = curTitle
            ).trim()
            if (synthesized.isNotEmpty() && (InteractionsClient.isDefaultSessionTitle(curTitle) || !agentProposedTitle.isNullOrBlank())) {
                if (synthesized != curTitle) return synthesized
            }
        }
        return null
    }

    private suspend fun populateChainIntoSession(
        sessionId: String,
        targetInteractionId: String,
        apiKey: String
    ): SessionModel? {
        val cleanTarget = targetInteractionId.trim()
        if (cleanTarget.isBlank() || apiKey.isBlank()) return repository.getSession(sessionId)
        val existing = repository.getSession(sessionId) ?: return null

        val chain = InteractionsClient.recoverConversationChain(cleanTarget, apiKey)
        if (chain.isEmpty()) return existing

        val lastItem = chain.last()
        val detectedAgent = lastItem.optString("agent").ifBlank { existing.agentName }
        val detectedModel = lastItem.optString("model")
            .ifBlank { lastItem.optJSONObject("agent_config")?.optString("model").orEmpty() }
            .ifBlank { existing.modelName }
        val detectedMode = if (lastItem.has("agent")) "agent" else existing.mode
        val detectedEnv = InteractionsClient.cleanEnvironmentId(
            lastItem.optString("environment_id")
                .ifBlank {
                    val envField = lastItem.opt("environment")
                    if (envField is String) envField else ""
                }
                .ifBlank { existing.environmentId }
        )

        var latestAgentTitle: String? = null
        var lastUserForTitle = ""
        var lastOutForTitle = ""

        chain.forEachIndexed { idx, item ->
            val itemId = item.optString("id", "turn_${idx + 1}")
            val (uText, outText) = InteractionsClient.extractTextsFromInteraction(item)
            val itemTitle = item.optString("_agent_session_title", "").trim()
            if (itemTitle.isNotEmpty()) latestAgentTitle = itemTitle
            val knownLocalUser = repository.findTurnByInteractionId(itemId)?.userInputText.orEmpty()
            val effUser = uText.ifBlank { knownLocalUser }
            if (effUser.isNotBlank()) lastUserForTitle = effUser
            if (outText.isNotBlank()) lastOutForTitle = outText
            val itemEnv = InteractionsClient.cleanEnvironmentId(
                item.optString("environment_id").ifBlank { detectedEnv }
            )
            repository.upsertTurn(
                sessionId = sessionId,
                interactionId = itemId,
                turnIndex = idx + 1,
                previousInteractionId = item.optString("previous_interaction_id", ""),
                environmentId = itemEnv,
                userInputText = effUser,
                outputText = outText,
                status = item.optString("status", "completed"),
                stepsJson = item.optJSONArray("steps")?.toString() ?: "[]",
                usageJson = item.optJSONObject("usage")?.toString() ?: "{}",
                rawJson = item.toString(),
                createdAt = item.optString("created").takeIf { it.isNotBlank() }
            )
        }

        val autoTitle = resolveNextSessionTitle(
            session = existing,
            userPrompt = lastUserForTitle,
            outputText = lastOutForTitle,
            agentProposedTitle = latestAgentTitle
        ) ?: existing.title

        return repository.updateSession(
            sessionId = sessionId,
            title = autoTitle,
            mode = detectedMode,
            agentName = detectedAgent,
            modelName = detectedModel,
            environmentId = detectedEnv,
            lastInteractionId = lastItem.optString("id", cleanTarget)
        )
    }

    fun loadPreviousConversationIntoActiveSession(overrideId: String? = null) {
        val current = _uiState.value.activeSession ?: return
        val targetId = (overrideId ?: _uiState.value.effectivePreviousInteractionId).trim()
        if (targetId.isBlank()) {
            showError("Informe um previous_interaction_id válido (ex: v1_...) para carregar a conversa.")
            return
        }
        val apiKey = _uiState.value.apiKey
        if (apiKey.isBlank()) {
            showError("Configure sua Gemini API Key para buscar a conversa na API.")
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isImporting = true, errorMessage = null) }
            try {
                val loaded = populateChainIntoSession(current.id, targetId, apiKey)
                val all = repository.listSessions()
                _uiState.update {
                    it.copy(
                        isImporting = false,
                        sessions = all,
                        activeSession = loaded,
                        customPrevInteractionId = null,
                        statusMessage = "${loaded?.turns?.size ?: 0} turno(s) carregado(s) na tela!"
                    )
                }
                pushSessionToCloudBg(current.id)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isImporting = false,
                        errorMessage = e.message ?: "Erro ao carregar conversa anterior."
                    )
                }
            }
        }
    }

    fun updateActiveSessionSettings(
        title: String? = null,
        titleLockedByUser: Boolean? = null,
        mode: String? = null,
        agentName: String? = null,
        modelName: String? = null,
        environmentId: String? = null,
        lastInteractionId: String? = null,
        maxTotalTokens: Int? = null,
        systemInstruction: String? = null,
        sources: List<SourceItem>? = null
    ) {
        val current = _uiState.value.activeSession ?: return
        val effectiveLock = titleLockedByUser ?: if (!title.isNullOrBlank() && title.trim() != current.title.trim()) {
            true
        } else {
            null
        }
        viewModelScope.launch {
            var updated = repository.updateSession(
                sessionId = current.id,
                title = title,
                titleLockedByUser = effectiveLock,
                mode = mode,
                agentName = agentName,
                modelName = modelName,
                environmentId = environmentId,
                lastInteractionId = lastInteractionId,
                maxTotalTokens = maxTotalTokens,
                systemInstruction = systemInstruction,
                sources = sources
            )
            val newLastId = lastInteractionId?.trim().orEmpty()
            val existingIds = current.turns.map { it.interactionId }.toSet()
            if (newLastId.isNotBlank() && newLastId !in existingIds && _uiState.value.apiKey.isNotBlank()) {
                _uiState.update { it.copy(isImporting = true) }
                try {
                    val loaded = populateChainIntoSession(current.id, newLastId, _uiState.value.apiKey)
                    if (loaded != null) {
                        updated = loaded
                    }
                } catch (_: Exception) {
                } finally {
                    _uiState.update { it.copy(isImporting = false) }
                }
            }
            val all = repository.listSessions()
            _uiState.update {
                it.copy(
                    sessions = all,
                    activeSession = updated
                )
            }
            pushSessionToCloudBg(current.id)
            showStatus(
                if (newLastId.isNotBlank() && newLastId !in existingIds && (updated?.turns?.isNotEmpty() == true)) {
                    "Conversa anterior (${updated?.turns?.size} turno(s)) carregada na tela!"
                } else {
                    "Configurações da sessão atualizadas!"
                }
            )
        }
    }

    fun deleteSession(sessionId: String) {
        val key = _uiState.value.apiKey
        viewModelScope.launch {
            repository.deleteSession(sessionId)
            if (key.isNotBlank()) {
                launch {
                    try {
                        InteractionsClient.deleteSessionFromFilesApi(sessionId, key)
                    } catch (_: Exception) {
                    }
                }
            }
            val remaining = repository.listSessions()
            val nextActive = if (remaining.isNotEmpty()) {
                repository.getSession(remaining.first().id)
            } else {
                repository.createSession()
            }
            val finalSessions = repository.listSessions()
            _uiState.update {
                it.copy(
                    sessions = finalSessions,
                    activeSession = nextActive,
                    customPrevInteractionId = null
                )
            }
        }
    }

    fun setExecutionMode(useLocal: Boolean, customWorkdir: String? = null) {
        val current = _uiState.value.activeSession ?: return
        val newEnvId = if (useLocal) {
            val dir = customWorkdir?.trim()?.takeIf { it.isNotEmpty() }
                ?: LocalAndroidAgent.extractWorkdirFromEnvId(
                    current.environmentId,
                    LocalAndroidAgent.getDefaultAndroidWorkdir()
                )
            "local:$dir"
        } else {
            if (LocalAndroidAgent.isLocalEnvironment(current.environmentId)) "" else current.environmentId
        }
        val clearedLastId = if (!useLocal && current.lastInteractionId.trim().startsWith("local_")) "" else null
        updateActiveSessionSettings(
            environmentId = newEnvId,
            lastInteractionId = clearedLastId
        )
    }

    fun sendMessage(promptText: String) {
        val prompt = promptText.trim()
        var session = _uiState.value.activeSession ?: return
        val apiKey = _uiState.value.apiKey
        if (prompt.isEmpty()) return
        if (apiKey.isBlank()) {
            showError("Configure sua Gemini API Key clicando no ícone de chave 🔑 no topo.")
            return
        }

        viewModelScope.launch {
            _uiState.update { it.copy(isSending = true, errorMessage = null) }
            try {
                val promptSentAt = nowIso()
                if (LocalAndroidAgent.isLocalEnvironment(session.environmentId)) {
                    val workdir = LocalAndroidAgent.extractWorkdirFromEnvId(
                        session.environmentId,
                        LocalAndroidAgent.getDefaultAndroidWorkdir()
                    )
                    val prevId = (_uiState.value.customPrevInteractionId ?: session.lastInteractionId).trim()
                    val resp = LocalAndroidAgent.runLocalAndroidTurn(
                        prompt = prompt,
                        workdir = workdir,
                        modelName = session.modelName,
                        systemInstruction = session.systemInstruction,
                        historyTurns = session.turns,
                        apiKey = apiKey
                    )
                    val newInteractionId = resp.optString("id", "local_${System.currentTimeMillis()}")
                    val returnedEnvId = resp.optString("environment_id", "local:$workdir")
                    val outText = resp.optString("output_text", "")
                    val turnStatus = resp.optString("status", "completed")
                    val nextIndex = session.turns.size + 1

                    val newTitle = resolveNextSessionTitle(
                        session = session,
                        userPrompt = prompt,
                        outputText = outText,
                        agentProposedTitle = resp.optString("_agent_session_title").takeIf { it.isNotBlank() }
                    ) ?: session.title

                    repository.upsertTurn(
                        sessionId = session.id,
                        interactionId = newInteractionId,
                        turnIndex = nextIndex,
                        previousInteractionId = prevId,
                        environmentId = returnedEnvId,
                        userInputText = prompt,
                        outputText = outText,
                        status = turnStatus,
                        stepsJson = resp.optJSONArray("steps")?.toString() ?: "[]",
                        usageJson = resp.optJSONObject("usage")?.toString() ?: "{}",
                        rawJson = resp.toString(),
                        createdAt = promptSentAt
                    )

                    val updatedSession = repository.updateSession(
                        sessionId = session.id,
                        title = newTitle,
                        environmentId = returnedEnvId,
                        lastInteractionId = newInteractionId
                    )
                    val allSessions = repository.listSessions()
                    _uiState.update {
                        it.copy(
                            isSending = false,
                            sessions = allSessions,
                            activeSession = updatedSession,
                            customPrevInteractionId = null
                        )
                    }
                    pushSessionToCloudBg(session.id)
                    return@launch
                }

                val customPrev = _uiState.value.customPrevInteractionId?.trim().orEmpty()
                val initialLocalLast = session.lastInteractionId.trim()
                val isManualFork = customPrev.isNotEmpty() && initialLocalLast.isNotEmpty() && customPrev != initialLocalLast

                // PROTEÇÃO PRE-FLIGHT CONTRA DESSINCRONIZAÇÃO (SPLIT-BRAIN):
                // Antes de enviar o prompt, verifica na Gemini Files API se outro dispositivo avançou esta sessão.
                if (!isManualFork) {
                    try {
                        val cloudMeta = InteractionsClient.getSyncedSessionFromFilesApi(session.id, apiKey)
                        if (cloudMeta != null) {
                            val cLast = cloudMeta.lastInteractionId.trim()
                            val cEnv = InteractionsClient.cleanEnvironmentId(cloudMeta.environmentId)
                            val existingIds = session.turns.map { it.interactionId }.toSet()
                            val mergedUploads = mergeUploadedFiles(session.uploadedFiles, cloudMeta.uploadedFiles)
                            val uploadsChanged = mergedUploads.size != session.uploadedFiles.size

                            if (cLast.isNotBlank() && cLast != session.lastInteractionId.trim() && cLast !in existingIds) {
                                repository.updateSession(
                                    sessionId = session.id,
                                    environmentId = cEnv.ifBlank { session.environmentId }.takeIf { it.isNotBlank() },
                                    lastInteractionId = cLast,
                                    uploadedFiles = if (uploadsChanged) mergedUploads else null
                                )
                                val loaded = populateChainIntoSession(session.id, cLast, apiKey)
                                if (loaded != null) {
                                    session = loaded
                                }
                            } else if (uploadsChanged || (cEnv.isNotBlank() && session.environmentId.isBlank())) {
                                val updated = repository.updateSession(
                                    sessionId = session.id,
                                    environmentId = cEnv.ifBlank { session.environmentId }.takeIf { it.isNotBlank() },
                                    uploadedFiles = if (uploadsChanged) mergedUploads else null
                                )
                                if (updated != null) {
                                    session = updated
                                }
                            }
                        }
                    } catch (_: Exception) {
                    }
                }

                val prevId = if (isManualFork) customPrev else session.lastInteractionId.trim()
                if (prevId.isNotBlank() && !prevId.startsWith("local_") && session.turns.isEmpty()) {
                    try {
                        val loaded = populateChainIntoSession(session.id, prevId, apiKey)
                        if (loaded != null) {
                            session = loaded
                        }
                    } catch (_: Exception) {
                    }
                }
                val envId = if (LocalAndroidAgent.isLocalEnvironment(session.environmentId)) "" else session.environmentId
                val uploadedFiles = session.uploadedFiles.ifEmpty {
                    repository.findUploadedFilesForEnvironment(envId)
                }

                // Monta resumo dos últimos 6 turnos para fallback resiliente se previous_interaction_id falhar
                val historyLines = session.turns.takeLast(6)
                    .filter { it.status in listOf("completed", "incomplete") }
                    .mapNotNull { t ->
                        if (t.userInputText.isNotBlank() || t.outputText.isNotBlank()) {
                            "Usuário: ${t.userInputText.take(600)}\nAgente: ${t.outputText.take(1200)}"
                        } else null
                    }
                val fallbackHistory = historyLines.takeIf { it.isNotEmpty() }?.joinToString("\n---\n")

                // Se algum turno anterior apontando para prevId (ou o último turno da sessão)
                // falhou/foi cancelado, ou se prevId for um pseudo-ID local_, inicia cadeia limpa mantendo histórico
                var effectivePrevForRequest = prevId.trim()
                var effectivePrompt = prompt
                var proactivelyDroppedPrev = false
                if (effectivePrevForRequest.startsWith("local_")) {
                    effectivePrevForRequest = ""
                    proactivelyDroppedPrev = true
                    if (!fallbackHistory.isNullOrBlank()) {
                        effectivePrompt = "[HISTÓRICO RESUMIDO DA SESSÃO ANTERIOR]:\n$fallbackHistory\n\n[NOVA INSTRUÇÃO DO USUÁRIO]:\n$prompt"
                    }
                } else if (effectivePrevForRequest.isNotEmpty() && session.turns.isNotEmpty()) {
                    val chainPoisoned = session.turns.any { t ->
                        t.status in listOf("failed", "cancelled") &&
                            (t.previousInteractionId.trim() == effectivePrevForRequest ||
                                t.interactionId.trim() == effectivePrevForRequest)
                    } || (session.turns.last().status in listOf("failed", "cancelled"))
                    if (chainPoisoned) {
                        effectivePrevForRequest = ""
                        proactivelyDroppedPrev = true
                        if (!fallbackHistory.isNullOrBlank()) {
                            effectivePrompt = "[HISTÓRICO RESUMIDO DA SESSÃO ANTERIOR]:\n$fallbackHistory\n\n[NOVA INSTRUÇÃO DO USUÁRIO]:\n$prompt"
                        }
                    }
                }

                val payload = InteractionsClient.buildCreatePayload(
                    prompt = effectivePrompt,
                    mode = session.mode,
                    agentName = session.agentName,
                    modelName = session.modelName,
                    previousInteractionId = effectivePrevForRequest.takeIf { it.isNotBlank() },
                    environmentId = envId,
                    maxTotalTokens = session.maxTotalTokens,
                    systemInstruction = session.systemInstruction,
                    background = _uiState.value.backgroundMode,
                    sources = session.sources,
                    uploadedFiles = uploadedFiles,
                    allowAgentSessionNaming = !session.titleLockedByUser
                )

                val resp = InteractionsClient.createInteraction(
                    payload = payload,
                    apiKey = apiKey,
                    fallbackHistoryText = fallbackHistory,
                    fallbackSources = session.sources
                )
                if (proactivelyDroppedPrev) {
                    resp.put("_dropped_previous_interaction_id", true)
                }

                val newInteractionId = resp.optString("id", "turn_${System.currentTimeMillis()}")
                val fallbackEnv = if (resp.has("_dropped_environment_id")) "" else envId
                val returnedEnvId = InteractionsClient.cleanEnvironmentId(
                    resp.optString("environment_id").ifBlank { fallbackEnv }
                )
                val effectivePrevId = if (resp.has("_dropped_previous_interaction_id")) "" else effectivePrevForRequest
                val (_, outText) = InteractionsClient.extractTextsFromInteraction(resp, fallbackUserInput = prompt)
                val turnStatus = resp.optString("status", "completed")
                val nextIndex = session.turns.size + 1

                val newTitle = resolveNextSessionTitle(
                    session = session,
                    userPrompt = prompt,
                    outputText = outText,
                    agentProposedTitle = resp.optString("_agent_session_title").takeIf { it.isNotBlank() }
                ) ?: session.title

                repository.upsertTurn(
                    sessionId = session.id,
                    interactionId = newInteractionId,
                    turnIndex = nextIndex,
                    previousInteractionId = effectivePrevId,
                    environmentId = returnedEnvId,
                    userInputText = prompt,
                    outputText = outText,
                    status = turnStatus,
                    stepsJson = resp.optJSONArray("steps")?.toString() ?: "[]",
                    usageJson = resp.optJSONObject("usage")?.toString() ?: "{}",
                    rawJson = resp.toString(),
                    createdAt = resp.optString("created").takeIf { it.isNotBlank() } ?: promptSentAt
                )

                val nextLastId = if (turnStatus !in listOf("failed", "cancelled")) newInteractionId else ""
                val updatedSession = repository.updateSession(
                    sessionId = session.id,
                    title = newTitle,
                    environmentId = returnedEnvId,
                    lastInteractionId = nextLastId
                )
                val allSessions = repository.listSessions()

                _uiState.update {
                    it.copy(
                        isSending = false,
                        sessions = allSessions,
                        activeSession = updatedSession,
                        customPrevInteractionId = null
                    )
                }

                pushSessionToCloudBg(session.id)
                checkAndStartPollingIfNeeded(updatedSession)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isSending = false,
                        errorMessage = e.message ?: "Erro ao enviar mensagem."
                    )
                }
            }
        }
    }

    private fun checkAndStartPollingIfNeeded(session: SessionModel?) {
        pollingJob?.cancel()
        if (session == null) return
        val inProgressTurn = session.turns.lastOrNull { it.status == "in_progress" } ?: return

        pollingJob = viewModelScope.launch {
            while (isActive) {
                delay(3200L)
                val curSession = _uiState.value.activeSession ?: break
                val targetTurn = curSession.turns.lastOrNull { it.status == "in_progress" } ?: break
                try {
                    pollSingleTurnInternal(curSession, targetTurn.interactionId)
                } catch (_: Exception) {
                }
            }
        }
    }

    fun pollTurnManually(interactionId: String) {
        val curSession = _uiState.value.activeSession ?: return
        viewModelScope.launch {
            try {
                pollSingleTurnInternal(curSession, interactionId)
            } catch (e: Exception) {
                showError(e.message ?: "Erro ao atualizar turno.")
            }
        }
    }

    private suspend fun pollSingleTurnInternal(session: SessionModel, interactionId: String) {
        val apiKey = _uiState.value.apiKey
        if (apiKey.isBlank()) return

        val resp = InteractionsClient.getInteraction(
            interactionId = interactionId,
            includeInput = true,
            apiKey = apiKey
        )
        val existingTurn = session.turns.find { it.interactionId == interactionId }
        val turnIndex = existingTurn?.turnIndex ?: (session.turns.size + 1)
        val fallbackInput = existingTurn?.userInputText.orEmpty()

        val (rawUText, outText) = InteractionsClient.extractTextsFromInteraction(resp, fallbackInput)
        val uText = if (fallbackInput.isNotBlank() && rawUText.startsWith("[HISTÓRICO RESUMIDO DA SESSÃO ANTERIOR]:")) {
            fallbackInput
        } else {
            rawUText
        }
        val returnedEnvId = InteractionsClient.cleanEnvironmentId(
            resp.optString("environment_id").ifBlank { session.environmentId }
        )
        val turnStatus = resp.optString("status", "completed")
        val prevUsed = resp.optString("previous_interaction_id")
            .ifBlank { existingTurn?.previousInteractionId.orEmpty() }
            .trim()

        if (turnStatus in listOf("failed", "cancelled") && outText.isBlank() && prevUsed.isNotBlank() && uText.isNotBlank()) {
            val historyLines = session.turns
                .filter { it.interactionId != interactionId && it.status in listOf("completed", "incomplete") }
                .takeLast(6)
                .mapNotNull { t ->
                    if (t.userInputText.isNotBlank() || t.outputText.isNotBlank()) {
                        "Usuário: ${t.userInputText.take(600)}\nAgente: ${t.outputText.take(1200)}"
                    } else null
                }
            val fallbackHistory = historyLines.takeIf { it.isNotEmpty() }?.joinToString("\n---\n")
            val recoveryPrompt = if (!fallbackHistory.isNullOrBlank()) {
                "[HISTÓRICO RESUMIDO DA SESSÃO ANTERIOR]:\n$fallbackHistory\n\n[NOVA INSTRUÇÃO DO USUÁRIO]:\n$uText"
            } else {
                uText
            }
            val uploadedFiles = session.uploadedFiles.ifEmpty {
                repository.findUploadedFilesForEnvironment(returnedEnvId)
            }
            try {
                val retryPayload = InteractionsClient.buildCreatePayload(
                    prompt = recoveryPrompt,
                    mode = session.mode,
                    agentName = session.agentName,
                    modelName = session.modelName,
                    previousInteractionId = null,
                    environmentId = returnedEnvId,
                    maxTotalTokens = session.maxTotalTokens,
                    systemInstruction = session.systemInstruction,
                    background = true,
                    sources = session.sources,
                    uploadedFiles = uploadedFiles,
                    allowAgentSessionNaming = !session.titleLockedByUser
                )
                val retryResp = InteractionsClient.createInteraction(
                    payload = retryPayload,
                    apiKey = apiKey,
                    fallbackHistoryText = fallbackHistory
                )
                retryResp.put("_dropped_previous_interaction_id", prevUsed)
                val newId = retryResp.optString("id", "turn_${System.currentTimeMillis()}")
                val newEnv = InteractionsClient.cleanEnvironmentId(
                    retryResp.optString("environment_id").ifBlank { returnedEnvId }
                )
                val (_, retryOut) = InteractionsClient.extractTextsFromInteraction(retryResp, fallbackUserInput = uText)
                val retryStatus = retryResp.optString("status", "in_progress")

                repository.deleteTurn(session.id, interactionId)
                repository.upsertTurn(
                    sessionId = session.id,
                    interactionId = newId,
                    turnIndex = turnIndex,
                    previousInteractionId = "",
                    environmentId = newEnv,
                    userInputText = uText,
                    outputText = retryOut,
                    status = retryStatus,
                    stepsJson = retryResp.optJSONArray("steps")?.toString() ?: "[]",
                    usageJson = retryResp.optJSONObject("usage")?.toString() ?: "{}",
                    rawJson = retryResp.toString(),
                    createdAt = existingTurn?.createdAt ?: retryResp.optString("created").takeIf { it.isNotBlank() }
                )
                val updated = repository.updateSession(
                    sessionId = session.id,
                    environmentId = newEnv,
                    lastInteractionId = if (retryStatus !in listOf("failed", "cancelled")) newId else ""
                )
                val all = repository.listSessions()
                _uiState.update {
                    it.copy(
                        sessions = all,
                        activeSession = updated
                    )
                }
                pushSessionToCloudBg(session.id)
                return
            } catch (_: Exception) {
            }
        }

        repository.upsertTurn(
            sessionId = session.id,
            interactionId = interactionId,
            turnIndex = turnIndex,
            previousInteractionId = prevUsed,
            environmentId = returnedEnvId,
            userInputText = uText,
            outputText = outText,
            status = turnStatus,
            stepsJson = resp.optJSONArray("steps")?.toString() ?: existingTurn?.stepsJson ?: "[]",
            usageJson = resp.optJSONObject("usage")?.toString() ?: existingTurn?.usageJson ?: "{}",
            rawJson = resp.toString(),
            createdAt = existingTurn?.createdAt ?: resp.optString("created").takeIf { it.isNotBlank() }
        )

        val nextLastId = if (turnStatus in listOf("failed", "cancelled")) {
            ""
        } else {
            interactionId
        }

        val nextTitle = resolveNextSessionTitle(
            session = session,
            userPrompt = uText,
            outputText = outText,
            agentProposedTitle = resp.optString("_agent_session_title").takeIf { it.isNotBlank() }
        )

        val updated = repository.updateSession(
            sessionId = session.id,
            title = nextTitle,
            environmentId = returnedEnvId,
            lastInteractionId = nextLastId
        )
        val all = repository.listSessions()
        _uiState.update {
            it.copy(
                sessions = all,
                activeSession = updated
            )
        }
        if (turnStatus != "in_progress") {
            pushSessionToCloudBg(session.id)
        }
    }

    fun cancelTurn(interactionId: String) {
        val session = _uiState.value.activeSession ?: return
        val apiKey = _uiState.value.apiKey
        viewModelScope.launch {
            try {
                pollingJob?.cancel()
                val resp = InteractionsClient.cancelInteraction(interactionId, apiKey)
                val existingTurn = session.turns.find { it.interactionId == interactionId }
                val turnIndex = existingTurn?.turnIndex ?: (session.turns.size + 1)
                val (uText, outText) = InteractionsClient.extractTextsFromInteraction(
                    resp,
                    existingTurn?.userInputText.orEmpty()
                )
                val returnedEnvId = InteractionsClient.cleanEnvironmentId(
                    resp.optString("environment_id")
                        .ifBlank { existingTurn?.environmentId.orEmpty() }
                        .ifBlank { session.environmentId }
                )

                repository.upsertTurn(
                    sessionId = session.id,
                    interactionId = interactionId,
                    turnIndex = turnIndex,
                    previousInteractionId = existingTurn?.previousInteractionId.orEmpty(),
                    environmentId = returnedEnvId,
                    userInputText = uText,
                    outputText = outText.ifBlank { existingTurn?.outputText.orEmpty() }
                        .ifBlank { "(Execução cancelada pelo usuário)" },
                    status = "cancelled",
                    stepsJson = resp.optJSONArray("steps")?.toString() ?: existingTurn?.stepsJson ?: "[]",
                    usageJson = resp.optJSONObject("usage")?.toString() ?: existingTurn?.usageJson ?: "{}",
                    rawJson = resp.toString(),
                    createdAt = existingTurn?.createdAt
                )

                val updated = repository.updateSession(
                    sessionId = session.id,
                    environmentId = returnedEnvId,
                    lastInteractionId = ""
                )
                _uiState.update {
                    it.copy(
                        sessions = repository.listSessions(),
                        activeSession = updated,
                        statusMessage = "Interação cancelada."
                    )
                }
            } catch (e: Exception) {
                showError(e.message ?: "Erro ao cancelar interação.")
            }
        }
    }

    fun forkFromTurn(interactionId: String, customTitle: String? = null) {
        val session = _uiState.value.activeSession ?: return
        viewModelScope.launch {
            val forked = repository.forkSession(session.id, interactionId, customTitle) ?: return@launch
            val all = repository.listSessions()
            _uiState.update {
                it.copy(
                    sessions = all,
                    activeSession = forked,
                    customPrevInteractionId = null,
                    statusMessage = "Conversa ramificada (Fork) com sucesso!"
                )
            }
            pushSessionToCloudBg(forked.id)
        }
    }

    fun importChainById(
        interactionId: String,
        environmentId: String = "",
        title: String = "",
        mode: String = "agent",
        agentName: String = "antigravity-preview-09-2026",
        modelName: String = "gemini-4-argon",
        fetchHistory: Boolean = true
    ) {
        val targetId = interactionId.trim()
        if (targetId.isBlank()) {
            showError("Informe o interaction_id (ex: v1_...).")
            return
        }
        val apiKey = _uiState.value.apiKey

        viewModelScope.launch {
            _uiState.update { it.copy(isImporting = true, errorMessage = null) }
            try {
                if (!fetchHistory) {
                    val effTitle = title.ifBlank { "Continuação (${targetId.take(14)}...)" }
                    val created = repository.createSession(
                        title = effTitle,
                        mode = mode,
                        agentName = agentName,
                        modelName = modelName,
                        environmentId = InteractionsClient.cleanEnvironmentId(environmentId),
                        lastInteractionId = targetId
                    )
                    _uiState.update {
                        it.copy(
                            isImporting = false,
                            sessions = repository.listSessions(),
                            activeSession = created,
                            statusMessage = "Sessão vinculada ao ID $targetId!"
                        )
                    }
                    pushSessionToCloudBg(created.id)
                    return@launch
                }

                val chain = InteractionsClient.recoverConversationChain(targetId, apiKey)
                if (chain.isEmpty()) {
                    throw IllegalStateException("Nenhum turno encontrado para o ID informado.")
                }

                val lastItem = chain.last()
                val detectedAgent = lastItem.optString("agent").ifBlank { agentName }
                val detectedModel = lastItem.optString("model")
                    .ifBlank { lastItem.optJSONObject("agent_config")?.optString("model").orEmpty() }
                    .ifBlank { modelName }
                val detectedMode = if (lastItem.has("agent")) "agent" else mode
                val detectedEnv = InteractionsClient.cleanEnvironmentId(
                    lastItem.optString("environment_id")
                        .ifBlank {
                            val envField = lastItem.opt("environment")
                            if (envField is String) envField else ""
                        }
                        .ifBlank { environmentId }
                )

                val (firstUserText, _) = InteractionsClient.extractTextsFromInteraction(chain.first())
                val autoTitle = title.ifBlank {
                    when {
                        firstUserText.length > 48 -> "${firstUserText.take(48)}..."
                        firstUserText.isNotBlank() -> firstUserText
                        else -> "Importada (${targetId.take(12)}...)"
                    }
                }

                val created = repository.createSession(
                    title = autoTitle,
                    mode = detectedMode,
                    agentName = detectedAgent,
                    modelName = detectedModel,
                    environmentId = detectedEnv,
                    lastInteractionId = lastItem.optString("id", targetId)
                )

                chain.forEachIndexed { idx, item ->
                    val (uText, outText) = InteractionsClient.extractTextsFromInteraction(item)
                    val itemEnv = InteractionsClient.cleanEnvironmentId(
                        item.optString("environment_id").ifBlank { detectedEnv }
                    )
                    repository.upsertTurn(
                        sessionId = created.id,
                        interactionId = item.optString("id", "turn_${idx + 1}"),
                        turnIndex = idx + 1,
                        previousInteractionId = item.optString("previous_interaction_id", ""),
                        environmentId = itemEnv,
                        userInputText = uText,
                        outputText = outText,
                        status = item.optString("status", "completed"),
                        stepsJson = item.optJSONArray("steps")?.toString() ?: "[]",
                        usageJson = item.optJSONObject("usage")?.toString() ?: "{}",
                        rawJson = item.toString(),
                        createdAt = item.optString("created").takeIf { it.isNotBlank() }
                    )
                }

                val fullSession = repository.getSession(created.id)
                _uiState.update {
                    it.copy(
                        isImporting = false,
                        sessions = repository.listSessions(),
                        activeSession = fullSession,
                        statusMessage = "${chain.size} turno(s) recuperado(s) com sucesso!"
                    )
                }
                pushSessionToCloudBg(created.id)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isImporting = false,
                        errorMessage = e.message ?: "Erro ao importar conversa."
                    )
                }
            }
        }
    }

    fun provisionEnvironmentForActiveSession(fromEnvironment: String? = null) {
        val session = _uiState.value.activeSession ?: return
        val apiKey = _uiState.value.apiKey
        viewModelScope.launch {
            _uiState.update { it.copy(isUploading = true, errorMessage = null) }
            try {
                val envData = InteractionsClient.createRemoteEnvironment(
                    sources = session.sources,
                    fromEnvironment = fromEnvironment,
                    apiKey = apiKey
                )
                val newEnvId = envData.optString("id")
                val updated = repository.updateSession(session.id, environmentId = newEnvId)
                _uiState.update {
                    it.copy(
                        isUploading = false,
                        sessions = repository.listSessions(),
                        activeSession = updated,
                        statusMessage = "Ambiente provisionado: $newEnvId"
                    )
                }
                pushSessionToCloudBg(session.id)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isUploading = false,
                        errorMessage = e.message ?: "Erro ao provisionar ambiente."
                    )
                }
            }
        }
    }

    fun loadRemoteEnvironments() {
        val apiKey = _uiState.value.apiKey
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingEnvironments = true, errorMessage = null) }
            try {
                val envs = InteractionsClient.listRemoteEnvironments(apiKey = apiKey)
                _uiState.update {
                    it.copy(
                        isLoadingEnvironments = false,
                        remoteEnvironments = envs
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingEnvironments = false,
                        errorMessage = e.message ?: "Erro ao listar environments."
                    )
                }
            }
        }
    }

    fun deleteRemoteEnvironments(environmentIds: List<String>) {
        val apiKey = _uiState.value.apiKey
        val cleanIds = environmentIds
            .map { InteractionsClient.cleanEnvironmentId(it) }
            .filter { it.isNotBlank() }
            .distinct()
        if (cleanIds.isEmpty()) return

        viewModelScope.launch {
            _uiState.update { it.copy(isDeletingEnvironments = true, errorMessage = null) }
            try {
                val (deletedCount, errors) = InteractionsClient.deleteRemoteEnvironmentsBulk(
                    environmentIds = cleanIds,
                    apiKey = apiKey
                )
                val deletedSet = cleanIds.toSet()

                // Se alguma sessão local apontava para um environment excluído, limpa a referência
                val sessionsList = repository.listSessions()
                val activeId = _uiState.value.activeSession?.id
                for (sess in sessionsList) {
                    val sessEnv = InteractionsClient.cleanEnvironmentId(sess.environmentId)
                    if (sessEnv.isNotBlank() && sessEnv in deletedSet) {
                        repository.updateSession(sess.id, environmentId = "")
                        pushSessionToCloudBg(sess.id)
                    }
                }

                val refreshedSessions = repository.listSessions()
                val refreshedActive = activeId?.let { repository.getSession(it) } ?: refreshedSessions.firstOrNull()
                val remainingEnvs = _uiState.value.remoteEnvironments.filterNot {
                    InteractionsClient.cleanEnvironmentId(it.id) in deletedSet
                }

                _uiState.update {
                    it.copy(
                        isDeletingEnvironments = false,
                        remoteEnvironments = remainingEnvs,
                        sessions = refreshedSessions,
                        activeSession = refreshedActive,
                        statusMessage = if (errors.isEmpty()) {
                            "$deletedCount environment(s) excluído(s) com sucesso!"
                        } else {
                            "$deletedCount excluído(s), ${errors.size} falha(s)."
                        },
                        errorMessage = errors.firstOrNull()
                    )
                }
                // Recarrega da nuvem para garantir consistência de quota
                val fresh = InteractionsClient.listRemoteEnvironments(apiKey = apiKey)
                _uiState.update { it.copy(remoteEnvironments = fresh) }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isDeletingEnvironments = false,
                        errorMessage = e.message ?: "Erro ao excluir environments."
                    )
                }
            }
        }
    }

    fun useRemoteEnvironmentForActiveSession(environmentId: String) {
        val session = _uiState.value.activeSession ?: return
        val cleanId = InteractionsClient.cleanEnvironmentId(environmentId)
        if (cleanId.isBlank()) return
        viewModelScope.launch {
            val updated = repository.updateSession(session.id, environmentId = cleanId)
            _uiState.update {
                it.copy(
                    sessions = repository.listSessions(),
                    activeSession = updated,
                    statusMessage = "Environment vinculado à sessão atual: $cleanId"
                )
            }
            pushSessionToCloudBg(session.id)
        }
    }

    private fun resolveSafeLocalTarget(baseDir: File, relOrTargetPath: String): File {
        val baseCanon = baseDir.canonicalFile
        var rel = relOrTargetPath.trim().replace("\\", "/")
        when {
            rel == "/workspace" || rel == "workspace" || rel == "/" || rel == "." -> rel = ""
            rel.startsWith("/workspace/") -> rel = rel.removePrefix("/workspace/")
            rel.startsWith("workspace/") -> rel = rel.removePrefix("workspace/")
            else -> rel = rel.trimStart('/')
        }
        val candidate = if (rel.isEmpty()) baseCanon else File(baseCanon, rel).canonicalFile
        val basePrefix = baseCanon.path.trimEnd(File.separatorChar) + File.separator
        if (candidate.path != baseCanon.path && !candidate.path.startsWith(basePrefix)) {
            throw IllegalArgumentException("Caminho relativo inválido fora do diretório local permitido.")
        }
        return candidate
    }

    private fun writeFilesLocally(
        baseDir: File,
        targetPath: String,
        filesPairs: List<Pair<String, ByteArray>>,
        overwrite: Boolean
    ): Pair<String, Long> {
        val targetRoot = resolveSafeLocalTarget(baseDir, targetPath)
        var totalWritten = 0L
        if (filesPairs.size == 1 && targetPath.trimEnd('/') !in listOf("", "/", ".", "/workspace", "workspace") && !targetRoot.isDirectory) {
            val (singleName, singleBytes) = filesPairs.first()
            if (!overwrite && targetRoot.exists()) {
                throw IllegalStateException("O arquivo '${targetRoot.name}' já existe e overwrite=false.")
            }
            targetRoot.parentFile?.mkdirs()
            targetRoot.writeBytes(singleBytes)
            totalWritten += singleBytes.size
            val extracted = InteractionsClient.extractTextFromDocumentBytes(singleName, singleBytes)
            if (!extracted.isNullOrBlank()) {
                File(targetRoot.parentFile, "${targetRoot.name}.extracted.txt").writeText(extracted, Charsets.UTF_8)
            }
            return targetRoot.absolutePath to totalWritten
        }

        targetRoot.mkdirs()
        for ((relName, bytes) in filesPairs) {
            val dest = resolveSafeLocalTarget(targetRoot, relName)
            if (!overwrite && dest.exists()) {
                throw IllegalStateException("O arquivo '${dest.name}' já existe e overwrite=false.")
            }
            dest.parentFile?.mkdirs()
            dest.writeBytes(bytes)
            totalWritten += bytes.size
            val extracted = InteractionsClient.extractTextFromDocumentBytes(dest.name, bytes)
            if (!extracted.isNullOrBlank()) {
                File(dest.parentFile, "${dest.name}.extracted.txt").writeText(extracted, Charsets.UTF_8)
            }
        }
        val savedTarget = if (filesPairs.size == 1) {
            resolveSafeLocalTarget(targetRoot, filesPairs.first().first).absolutePath
        } else {
            targetRoot.absolutePath
        }
        return savedTarget to totalWritten
    }

    fun uploadUrisToEnvironment(
        context: Context,
        uris: List<Uri>,
        targetPath: String = "/workspace",
        overwrite: Boolean = true,
        extract: Boolean = false,
        packAsTarGz: Boolean = false,
        resumable: Boolean = false
    ) {
        val session = _uiState.value.activeSession ?: return
        val apiKey = _uiState.value.apiKey
        if (uris.isEmpty()) return

        viewModelScope.launch {
            _uiState.update { it.copy(isUploading = true, errorMessage = null) }
            try {
                val filesPairs = mutableListOf<Pair<String, ByteArray>>()
                for (uri in uris) {
                    val name = resolveFileName(context, uri)
                    val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
                        ?: continue
                    filesPairs.add(name to bytes)
                }
                if (filesPairs.isEmpty()) {
                    throw IllegalStateException("Não foi possível ler os arquivos selecionados.")
                }

                if (LocalAndroidAgent.isLocalEnvironment(session.environmentId)) {
                    val workdir = LocalAndroidAgent.extractWorkdirFromEnvId(
                        session.environmentId,
                        LocalAndroidAgent.getDefaultAndroidWorkdir()
                    )
                    val baseDir = File(workdir).apply { mkdirs() }
                    val localEnvId = "local:${baseDir.absolutePath}"
                    val (savedPath, totalBytes) = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                        writeFilesLocally(baseDir, targetPath, filesPairs, overwrite)
                    }
                    val summaryLabel = if (filesPairs.size > 1) {
                        "Pacote (${filesPairs.size} arquivo(s))"
                    } else {
                        filesPairs.first().first
                    }
                    val record = UploadedFileRecord(
                        label = summaryLabel,
                        summary = summaryLabel,
                        targetPath = savedPath,
                        sizeBytes = totalBytes,
                        mimeType = "application/octet-stream",
                        extract = false,
                        overwrite = overwrite,
                        resumable = false,
                        uploadMode = "local_disk",
                        fileCount = filesPairs.size,
                        environmentId = localEnvId,
                        uploadedAt = nowIso()
                    )
                    val currentUploads = session.uploadedFiles.toMutableList().apply { add(record) }
                    val updated = repository.updateSession(
                        sessionId = session.id,
                        environmentId = localEnvId,
                        uploadedFiles = currentUploads
                    )
                    _uiState.update {
                        it.copy(
                            isUploading = false,
                            sessions = repository.listSessions(),
                            activeSession = updated,
                            statusMessage = "Salvo localmente em $savedPath!"
                        )
                    }
                    loadEnvironmentFiles(path = "")
                    return@launch
                }

                var envId = InteractionsClient.cleanEnvironmentId(session.environmentId)
                if (envId.isBlank() || envId == "remote") {
                    val envResp = InteractionsClient.createRemoteEnvironment(
                        sources = session.sources,
                        apiKey = apiKey
                    )
                    envId = InteractionsClient.cleanEnvironmentId(envResp.optString("id"))
                    repository.updateSession(session.id, environmentId = envId)
                }

                val shouldPack = packAsTarGz || filesPairs.size > 1
                val uploadRes = if (shouldPack) {
                    val tarGzBytes = InteractionsClient.packFilesAsTarGz(filesPairs)
                    InteractionsClient.uploadFileToEnvironment(
                        environmentId = envId,
                        targetPath = targetPath,
                        fileBytes = tarGzBytes,
                        mimeType = "application/x-tar",
                        overwrite = overwrite,
                        extract = true,
                        resumable = resumable,
                        apiKey = apiKey
                    )
                } else {
                    val (singleName, singleBytes) = filesPairs.first()
                    val effectiveTarget = if (targetPath.trimEnd('/') in listOf("/workspace", "workspace")) {
                        "/workspace/$singleName"
                    } else {
                        targetPath
                    }
                    InteractionsClient.uploadFileToEnvironment(
                        environmentId = envId,
                        targetPath = effectiveTarget,
                        fileBytes = singleBytes,
                        overwrite = overwrite,
                        extract = extract,
                        resumable = resumable,
                        apiKey = apiKey
                    )
                }

                val summaryLabel = if (shouldPack) {
                    "Pacote (${filesPairs.size} arquivo(s))"
                } else {
                    filesPairs.first().first
                }

                val record = UploadedFileRecord(
                    label = summaryLabel,
                    summary = summaryLabel,
                    targetPath = uploadRes.optString("target_path", targetPath),
                    sizeBytes = uploadRes.optLong("size_bytes", 0L),
                    mimeType = uploadRes.optString("mime_type", "application/octet-stream"),
                    extract = uploadRes.optBoolean("extract", shouldPack || extract),
                    overwrite = overwrite,
                    resumable = resumable,
                    uploadMode = uploadRes.optString("upload_mode", "direct_put"),
                    fileCount = filesPairs.size,
                    environmentId = envId,
                    uploadedAt = nowIso()
                )

                val currentUploads = session.uploadedFiles.toMutableList().apply { add(record) }
                val updated = repository.updateSession(
                    sessionId = session.id,
                    environmentId = envId,
                    uploadedFiles = currentUploads
                )

                _uiState.update {
                    it.copy(
                        isUploading = false,
                        sessions = repository.listSessions(),
                        activeSession = updated,
                        statusMessage = "Upload concluído em ${record.targetPath} ($envId)!"
                    )
                }
                pushSessionToCloudBg(session.id)
                loadEnvironmentFiles(path = "workspace")
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isUploading = false,
                        errorMessage = e.message ?: "Erro ao enviar arquivos para o ambiente."
                    )
                }
            }
        }
    }

    fun uploadFolderTreeToEnvironment(
        context: Context,
        treeUri: Uri,
        targetPath: String = "/workspace",
        overwrite: Boolean = true,
        resumable: Boolean = false
    ) {
        val session = _uiState.value.activeSession ?: return
        val apiKey = _uiState.value.apiKey

        viewModelScope.launch {
            _uiState.update { it.copy(isUploading = true, errorMessage = null) }
            try {
                val rootDoc = DocumentFile.fromTreeUri(context, treeUri)
                    ?: throw IllegalStateException("Não foi possível acessar a pasta selecionada.")

                val filesPairs = mutableListOf<Pair<String, ByteArray>>()
                collectDocumentTreeFiles(context, rootDoc, "", filesPairs)
                if (filesPairs.isEmpty()) {
                    throw IllegalStateException("A pasta selecionada está vazia.")
                }

                val folderName = rootDoc.name ?: "pasta"
                val label = "Pasta '$folderName' (${filesPairs.size} arquivos)"

                if (LocalAndroidAgent.isLocalEnvironment(session.environmentId)) {
                    val workdir = LocalAndroidAgent.extractWorkdirFromEnvId(
                        session.environmentId,
                        LocalAndroidAgent.getDefaultAndroidWorkdir()
                    )
                    val baseDir = File(workdir).apply { mkdirs() }
                    val localEnvId = "local:${baseDir.absolutePath}"
                    val (savedPath, totalBytes) = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                        writeFilesLocally(baseDir, targetPath, filesPairs, overwrite)
                    }
                    val record = UploadedFileRecord(
                        label = label,
                        summary = label,
                        targetPath = savedPath,
                        sizeBytes = totalBytes,
                        mimeType = "inode/directory",
                        extract = true,
                        overwrite = overwrite,
                        resumable = false,
                        uploadMode = "local_disk",
                        fileCount = filesPairs.size,
                        environmentId = localEnvId,
                        uploadedAt = nowIso()
                    )
                    val currentUploads = session.uploadedFiles.toMutableList().apply { add(record) }
                    val updated = repository.updateSession(
                        sessionId = session.id,
                        environmentId = localEnvId,
                        uploadedFiles = currentUploads
                    )
                    _uiState.update {
                        it.copy(
                            isUploading = false,
                            sessions = repository.listSessions(),
                            activeSession = updated,
                            statusMessage = "Pasta '$folderName' copiada em $savedPath!"
                        )
                    }
                    loadEnvironmentFiles(path = "")
                    return@launch
                }

                var envId = InteractionsClient.cleanEnvironmentId(session.environmentId)
                if (envId.isBlank() || envId == "remote") {
                    val envResp = InteractionsClient.createRemoteEnvironment(
                        sources = session.sources,
                        apiKey = apiKey
                    )
                    envId = InteractionsClient.cleanEnvironmentId(envResp.optString("id"))
                    repository.updateSession(session.id, environmentId = envId)
                }

                val tarGzBytes = InteractionsClient.packFilesAsTarGz(filesPairs)
                val uploadRes = InteractionsClient.uploadFileToEnvironment(
                    environmentId = envId,
                    targetPath = targetPath,
                    fileBytes = tarGzBytes,
                    mimeType = "application/x-tar",
                    overwrite = overwrite,
                    extract = true,
                    resumable = resumable,
                    apiKey = apiKey
                )

                val record = UploadedFileRecord(
                    label = label,
                    summary = label,
                    targetPath = uploadRes.optString("target_path", targetPath),
                    sizeBytes = tarGzBytes.size.toLong(),
                    mimeType = "application/x-tar",
                    extract = true,
                    overwrite = overwrite,
                    resumable = resumable,
                    uploadMode = uploadRes.optString("upload_mode", "direct_put"),
                    fileCount = filesPairs.size,
                    environmentId = envId,
                    uploadedAt = nowIso()
                )

                val currentUploads = session.uploadedFiles.toMutableList().apply { add(record) }
                val updated = repository.updateSession(
                    sessionId = session.id,
                    environmentId = envId,
                    uploadedFiles = currentUploads
                )

                _uiState.update {
                    it.copy(
                        isUploading = false,
                        sessions = repository.listSessions(),
                        activeSession = updated,
                        statusMessage = "Pasta '$folderName' extraída em ${record.targetPath}!"
                    )
                }
                pushSessionToCloudBg(session.id)
                loadEnvironmentFiles(path = targetPath.trimStart('/').ifBlank { "workspace" })
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isUploading = false,
                        errorMessage = e.message ?: "Erro ao enviar pasta para o ambiente."
                    )
                }
            }
        }
    }

    private fun collectDocumentTreeFiles(
        context: Context,
        dir: DocumentFile,
        prefix: String,
        out: MutableList<Pair<String, ByteArray>>
    ) {
        for (child in dir.listFiles()) {
            val childName = child.name ?: continue
            val relPath = if (prefix.isEmpty()) childName else "$prefix/$childName"
            if (child.isDirectory) {
                collectDocumentTreeFiles(context, child, relPath, out)
            } else if (child.isFile) {
                val bytes = context.contentResolver.openInputStream(child.uri)?.use { it.readBytes() }
                if (bytes != null) {
                    out.add(relPath to bytes)
                }
            }
        }
    }

    fun loadEnvironmentFiles(
        path: String = "workspace",
        environmentIdOverride: String? = null
    ) {
        val session = _uiState.value.activeSession ?: return
        val overrideClean = InteractionsClient.cleanEnvironmentId(environmentIdOverride.orEmpty())
        if (overrideClean.isBlank() && LocalAndroidAgent.isLocalEnvironment(session.environmentId)) {
            val workdir = LocalAndroidAgent.extractWorkdirFromEnvId(
                session.environmentId,
                LocalAndroidAgent.getDefaultAndroidWorkdir()
            )
            viewModelScope.launch {
                _uiState.update { it.copy(isListingFiles = true, errorMessage = null) }
                try {
                    val (resolvedPath, entries) = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                        val baseDir = File(workdir).apply { mkdirs() }.canonicalFile
                        val targetDir = resolveSafeLocalTarget(baseDir, path)
                        val list = mutableListOf<EnvFileEntry>()
                        if (targetDir.exists()) {
                            targetDir.walkTopDown()
                                .maxDepth(6)
                                .filter { it != targetDir }
                                .take(500)
                                .forEach { f ->
                                    val rel = f.relativeTo(baseDir).invariantSeparatorsPath
                                    list.add(
                                        EnvFileEntry(
                                            name = f.name,
                                            path = rel,
                                            sizeBytes = if (f.isFile) f.length() else 0L,
                                            type = if (f.isDirectory) "directory" else "file"
                                        )
                                    )
                                }
                        }
                        targetDir.absolutePath to list
                    }
                    _uiState.update {
                        it.copy(
                            isListingFiles = false,
                            envCurrentPath = resolvedPath,
                            envFiles = entries
                        )
                    }
                } catch (e: Exception) {
                    _uiState.update {
                        it.copy(
                            isListingFiles = false,
                            errorMessage = e.message ?: "Erro ao listar arquivos locais."
                        )
                    }
                }
            }
            return
        }

        val envId = if (overrideClean.isNotBlank()) {
            overrideClean
        } else {
            InteractionsClient.cleanEnvironmentId(session.environmentId)
        }
        val apiKey = _uiState.value.apiKey
        if (envId.isBlank() || envId == "remote") {
            showError("Esta sessão ainda não possui um environment_id ativo.")
            return
        }

        viewModelScope.launch {
            _uiState.update { it.copy(isListingFiles = true, errorMessage = null) }
            try {
                val knownPaths = if (overrideClean.isNotBlank()) {
                    emptyList()
                } else {
                    session.uploadedFiles.map { it.targetPath } + session.sources.map { it.target }
                }
                val (resolvedPath, entries) = InteractionsClient.listEnvironmentFiles(
                    environmentId = envId,
                    path = path,
                    recursive = true,
                    knownPaths = knownPaths,
                    apiKey = apiKey
                )
                _uiState.update {
                    it.copy(
                        isListingFiles = false,
                        envCurrentPath = resolvedPath,
                        envFiles = entries
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isListingFiles = false,
                        errorMessage = e.message ?: "Erro ao listar arquivos do sandbox."
                    )
                }
            }
        }
    }

    fun downloadAndShareEnvironmentFileOrSnapshot(
        context: Context,
        path: String? = null,
        environmentIdOverride: String? = null
    ) {
        val session = _uiState.value.activeSession ?: return
        val overrideClean = InteractionsClient.cleanEnvironmentId(environmentIdOverride.orEmpty())
        val isLocal = overrideClean.isBlank() && LocalAndroidAgent.isLocalEnvironment(session.environmentId)
        val envId = if (overrideClean.isNotBlank()) {
            overrideClean
        } else {
            InteractionsClient.cleanEnvironmentId(session.environmentId)
        }
        val apiKey = _uiState.value.apiKey
        if (!isLocal && (envId.isBlank() || envId == "remote")) {
            showError("Nenhum environment_id ativo para download.")
            return
        }

        viewModelScope.launch {
            _uiState.update { it.copy(isDownloadingSnapshot = true, errorMessage = null) }
            try {
                val resource = if (isLocal) {
                    val workdir = LocalAndroidAgent.extractWorkdirFromEnvId(
                        session.environmentId,
                        LocalAndroidAgent.getDefaultAndroidWorkdir()
                    )
                    kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                        val baseDir = File(workdir).apply { mkdirs() }.canonicalFile
                        val target = resolveSafeLocalTarget(baseDir, path.orEmpty())
                        if (!target.exists()) {
                            throw IllegalArgumentException("Caminho local não encontrado: ${path.orEmpty()}")
                        }
                        if (target.isFile) {
                            com.antigravity.studio.data.remote.DownloadedResource(
                                bytes = target.readBytes(),
                                fileName = target.name,
                                mimeType = "application/octet-stream"
                            )
                        } else {
                            val pairs = target.walkTopDown()
                                .filter { it.isFile }
                                .map { f -> f.relativeTo(target).invariantSeparatorsPath to f.readBytes() }
                                .toList()
                            if (pairs.isEmpty()) {
                                throw IllegalStateException("Nenhum arquivo encontrado na pasta local para compactar.")
                            }
                            val tarGz = InteractionsClient.packFilesAsTarGz(pairs)
                            val slug = target.name.ifBlank { "workspace" }
                            com.antigravity.studio.data.remote.DownloadedResource(
                                bytes = tarGz,
                                fileName = "local_snapshot_$slug.tar.gz",
                                mimeType = "application/gzip"
                            )
                        }
                    }
                } else {
                    val knownPaths = session.uploadedFiles.map { it.targetPath } +
                        session.sources.map { it.target }
                    InteractionsClient.downloadEnvironmentSnapshot(
                        environmentId = envId,
                        path = path,
                        knownPaths = knownPaths,
                        apiKey = apiKey
                    )
                }

                val exportDir = File(context.cacheDir, "exports").apply { mkdirs() }
                val outFile = File(exportDir, resource.fileName)
                outFile.writeBytes(resource.bytes)

                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    outFile
                )

                val shareIntent = Intent(Intent.ACTION_SEND).apply {
                    type = resource.mimeType
                    putExtra(Intent.EXTRA_STREAM, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                context.startActivity(
                    Intent.createChooser(shareIntent, "Salvar / Compartilhar ${resource.fileName}")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )

                _uiState.update {
                    it.copy(
                        isDownloadingSnapshot = false,
                        statusMessage = "Download concluído: ${resource.fileName}"
                    )
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isDownloadingSnapshot = false,
                        errorMessage = e.message ?: "Erro no download do ambiente."
                    )
                }
            }
        }
    }

    fun exportAndShareSessionMarkdown(context: Context) {
        val session = _uiState.value.activeSession ?: return
        val md = InteractionsClient.formatSessionAsMarkdown(session)
        val exportDir = File(context.cacheDir, "exports").apply { mkdirs() }
        val outFile = File(exportDir, "${session.id}.md")
        outFile.writeText(md, Charsets.UTF_8)

        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            outFile
        )
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/markdown"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_TEXT, md)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(
            Intent.createChooser(intent, "Exportar Conversa (.md)")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
    }

    private fun resolveFileName(context: Context, uri: Uri): String {
        var result: String? = null
        if (uri.scheme == "content") {
            context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) result = cursor.getString(idx)
                }
            }
        }
        if (result.isNullOrBlank()) {
            result = uri.path?.substringAfterLast('/')
        }
        return result?.ifBlank { "arquivo" } ?: "arquivo"
    }

    class Factory(private val repository: StudioRepository) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            return StudioViewModel(repository) as T
        }
    }
}
