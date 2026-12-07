<template>
  <div class="chat-root" @pointerdown.capture="ensurePagePermissionsOnce">
    <!-- 顶部：页面来源 + 重新加载 -->
    <header class="chat-header">
      <div class="src">
        <div class="src-title">{{ pageContext?.title || '网页对话' }}</div>
        <div class="src-url" v-if="pageContext">{{ shortUrl(pageContext.url) }}</div>
      </div>
      <button class="close-btn" :disabled="status === 'loading'" @click="clearChat" title="清空对话">×</button>
      <button class="reload-btn" :disabled="status === 'loading'" @click="reloadContext">
        {{ status === 'loading' ? '加载中…' : '重新加载' }}
      </button>
    </header>

    <!-- 次级 tab：设置与页面控制移出对话主区域，避免干扰聊天内容。 -->
    <nav class="side-tabs" role="tablist" aria-label="侧栏视图">
      <button
        type="button"
        role="tab"
        class="side-tab"
        :class="{ active: activeTab === 'chat' }"
        :aria-selected="activeTab === 'chat'"
        @click="activeTab = 'chat'"
      >对话<span v-if="pendingAgentTool" class="tab-dot" aria-label="有浏览器操作待确认"></span></button>
      <button
        type="button"
        role="tab"
        class="side-tab"
        :class="{ active: activeTab === 'highlights' }"
        :aria-selected="activeTab === 'highlights'"
        @click="openHighlightsTab"
      >高亮</button>
      <button
        type="button"
        role="tab"
        class="side-tab"
        :class="{ active: activeTab === 'settings' }"
        :aria-selected="activeTab === 'settings'"
        @click="activeTab = 'settings'"
      >设置<span v-if="hasConfigAlerts" class="tab-dot" aria-label="有配置提示"></span></button>
    </nav>

    <section v-if="activeTab === 'highlights'" class="tab-pane highlights-pane">
      <div class="highlights-head">
        <div class="highlights-title">本页高亮</div>
        <button class="highlights-refresh" type="button" :disabled="highlightsLoading" @click="loadHighlights">
          {{ highlightsLoading ? '读取中…' : '刷新' }}
        </button>
      </div>
      <p class="highlights-tip">在页面上选中文字即可高亮；这里管理本页已保存的高亮。</p>
      <div v-if="highlightError" class="banner config-warning" role="alert">{{ highlightError }}</div>
      <div v-else-if="highlightsLoading" class="highlights-empty">正在读取本页高亮…</div>
      <div v-else-if="highlightItems.length === 0" class="highlights-empty">本页还没有高亮。选中页面上的文字即可添加。</div>
      <ul v-else class="highlight-list">
        <li v-for="(item, index) in highlightItems" :key="item.id" class="highlight-item" :class="{ 'not-in-dom': !item.inDom }">
          <button class="highlight-jump" type="button" :disabled="highlightBusyId === item.id" @click="jumpToHighlight(item.id)" :title="item.inDom ? '跳转到页面位置' : '该高亮暂未在页面中找到'">
            <span class="highlight-index">{{ index + 1 }}</span>
            <span class="highlight-text">{{ item.text }}</span>
          </button>
          <button class="highlight-remove" type="button" :disabled="highlightBusyId === item.id" @click="removeHighlight(item.id)" title="删除这条高亮">删除</button>
        </li>
      </ul>
    </section>

    <section v-if="activeTab === 'settings'" class="tab-pane settings-pane">
      <div v-if="chatConfigIssues.length || chatOptionsError" class="banner config-warning" role="alert">
        {{ chatConfigIssues.length ? '配置提示：' + chatConfigIssues.join('；') : chatOptionsError }}
      </div>

      <section class="settings-block">
        <h2 class="settings-heading">运行设置 <span>{{ backendSummary }}</span></h2>
        <div class="chat-controls">
        <label>执行服务
          <select v-model="chatBackend" :disabled="streaming" @change="onBackendChange">
            <option value="translation">沿用网页翻译配置</option>
            <option value="remote">Vocal Saga 远端服务</option>
            <option value="workbuddy">本地 Workbuddy</option>
            <option value="opencode">本地 OpenCode</option>
            <option value="api">直接调用模型 API</option>
          </select>
        </label>
        <label>模型 ID
          <input
            v-model="chatModel"
            :disabled="streaming"
            list="chat-model-options"
            autocomplete="off"
            spellcheck="false"
            placeholder="输入或选择模型 ID"
            @change="saveChatSettings"
          />
          <datalist id="chat-model-options">
            <option v-for="id in modelChoices" :key="id" :value="id" />
          </datalist>
        </label>
        <p v-if="chatBackend === 'translation'" class="field-hint chat-wide">{{ translationRouteHint }}</p>

        <template v-if="chatBackend === 'api'">
          <label>API Provider
            <select v-model="chatProvider" :disabled="streaming" @change="onApiProviderChange">
              <option value="deepseek">DeepSeek</option>
              <option value="gemini">Google Gemini</option>
              <option value="openai">OpenAI</option>
              <option value="compatible">OpenAI-compatible</option>
            </select>
          </label>
          <label class="wide-field">API Base URL
            <input v-model="chatApiBaseUrl" :disabled="streaming" autocomplete="url" spellcheck="false" placeholder="https://api.example.com/v1" @change="saveChatSettings" />
          </label>
          <label class="wide-field">API Key
            <input v-model="chatApiKey" type="password" :disabled="streaming" autocomplete="off" placeholder="输入 API Key" @change="saveChatSettings" />
          </label>
        </template>

        <details class="advanced-settings chat-wide">
          <summary>高级参数</summary>
          <div class="advanced-grid">
            <label>思考模式
              <select v-model="chatThinkingMode" :disabled="streaming" @change="saveChatSettings">
                <option value="disabled">关闭</option>
                <option value="adaptive">自适应</option>
                <option value="enabled">开启</option>
              </select>
            </label>
            <label>思考强度
              <select v-model="chatEffort" :disabled="streaming" @change="saveChatSettings">
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
                <option value="xhigh">极高</option>
              </select>
            </label>
            <label v-if="chatBackend === 'remote'" class="wide-field">远端服务 Token
              <input v-model="remoteServiceToken" type="password" autocomplete="off" placeholder="Vocal Saga AUTH_KEY" @change="onRemoteTokenChange" />
            </label>
            <label v-if="chatBackend !== 'remote' && chatBackend !== 'translation' && chatBackend !== 'api' && availableSkills.length" class="wide-field">Agent Skills（服务端）
              <select v-model="chatSkillIds" multiple :disabled="streaming" @change="saveChatSettings">
                <option v-for="skill in availableSkills" :key="skill.id" :value="skill.id">{{ skill.name }}</option>
              </select>
            </label>
          </div>
        </details>
        <p v-if="chatOptionsError" class="chat-options-error">{{ chatOptionsError }}</p>
      </div>
    </section>

    <!-- 页面控制：自动运行，不再逐项勾选；高级数据工具按需展开。 -->
    <section class="page-control-strip">
      <div class="page-control-head">
        <div class="page-control-copy">
          <strong>页面控制</strong>
          <span>{{ pageControlSummary }}</span>
        </div>
        <button type="button" class="page-control-toggle" @click="togglePageControl">
          {{ pageControlEnabled ? '自动运行中' : '已暂停' }}
        </button>
      </div>
      <div v-if="pageControlEnabled" class="page-control-status">
        <span>{{ pagePermissionLabel }}</span>
        <span>DOM 读取{{ pageDomEnabled ? '已开启' : '未开启' }}</span>
        <span>网络{{ pageNetworkEnabled ? '记录中' : '未记录' }}</span>
        <span>Cookie{{ cookieRecords.length ? ` ${cookieRecords.length} 项` : '未读取' }}</span>
      </div>

      <details v-if="pageControlEnabled" class="page-tools">
        <summary>页面工具与隐私 <span>{{ pageToolsSummary }}</span></summary>
        <section class="page-control-content">
          <p class="page-control-help">页面读取、查找、滚动和点击预览自动可用；点击、提交等动作仍需逐次确认。网络、Cookie、DOM 快照和页面存储只在本侧栏内存中显示，不会发送给模型。</p>

          <div class="page-control-section">
            <div class="page-control-section-head">
              <strong>网络请求</strong>
              <button type="button" @click="toggleNetworkCapture">{{ pageNetworkEnabled ? '停止并清除' : '开始记录' }}</button>
            </div>
            <p class="page-control-help">自动选择 CDP 或 webRequest；最多保留 150 条请求，每个正文最多 32 KB，并对凭证字段脱敏。</p>
            <p v-if="networkError" class="network-error">{{ networkError }}</p>
            <div class="network-list">
              <button v-for="item in networkSnapshot.requests" :key="item.id" @click="selectedNetworkId = item.id" :class="{ selected: selectedNetworkId === item.id }">
                <b>{{ item.method }}</b><span>{{ item.status || item.error || '…' }}</span><span>{{ networkLabel(item.url) }}</span>
              </button>
              <p v-if="!networkSnapshot.requests.length">暂无网络记录。</p>
            </div>
            <pre v-if="selectedNetworkRequest">{{ JSON.stringify(selectedNetworkRequest, null, 2) }}</pre>
          </div>

          <div class="page-control-section">
            <div class="page-control-section-head">
              <strong>当前站点 Cookie（只读）</strong>
              <div class="page-control-actions">
                <button :disabled="!pageContext || cookieLoading" @click="readSiteCookies">{{ cookieLoading ? '读取中…' : cookieRecords.length ? '重新读取' : '读取 Cookie' }}</button>
                <button v-if="cookieRecords.length" @click="clearCookieAccess">清除显示</button>
              </div>
            </div>
            <p class="page-control-help">仅查询当前页面 URL 匹配的 Cookie，包括 HttpOnly；值默认隐藏，不写入历史，也不会发送给模型。</p>
            <p v-if="cookieError" class="network-error">{{ cookieError }}</p>
            <div v-if="cookieRecords.length" class="cookie-list">
              <div v-for="cookie in cookieRecords" :key="cookieKey(cookie)" class="cookie-row">
                <div class="cookie-meta">
                  <strong>{{ cookie.name }}</strong>
                  <span>{{ cookie.domain }}{{ cookie.path }}</span>
                  <span>{{ [cookie.httpOnly ? 'HttpOnly' : '', cookie.secure ? 'Secure' : '', cookie.sameSite].filter(Boolean).join(' · ') }}</span>
                </div>
                <code>{{ revealedCookieKeys.has(cookieKey(cookie)) ? cookie.value : '••••••••' }}</code>
                <button @click="toggleCookieReveal(cookie)">{{ revealedCookieKeys.has(cookieKey(cookie)) ? '隐藏' : '显示' }}</button>
              </div>
            </div>
            <p v-else-if="!cookieLoading" class="page-control-help">尚未读取，或当前页面没有可读取的 Cookie。</p>
          </div>

          <div class="page-control-section">
            <div class="page-control-section-head">
              <strong>完整 DOM 快照</strong>
              <button :disabled="!pageDomEnabled || !pageContext || pageDomLoading" @click="capturePageDom">{{ pageDomLoading ? '读取中…' : '读取当前页面 DOM' }}</button>
            </div>
            <p class="page-control-help">读取当前页面 documentElement.outerHTML，最多保留 300 KB；快照可能包含个人信息，只在侧栏内存中显示。</p>
            <p v-if="pageDomError" class="network-error">{{ pageDomError }}</p>
            <details v-if="pageDomSnapshot" class="page-dom-preview">
              <summary>查看 DOM（原始 {{ pageDomSnapshot.originalLength }} 字节{{ pageDomSnapshot.truncated ? '，已截断至 300 KB' : '' }}）</summary>
              <pre>{{ pageDomSnapshot.html }}</pre>
            </details>
          </div>

          <div class="page-control-section">
            <div class="page-control-section-head">
              <strong>页面存储</strong>
              <button :disabled="!pageDomEnabled || !pageContext || pageStorageLoading" @click="capturePageStorage">{{ pageStorageLoading ? '读取中…' : '读取 localStorage / sessionStorage' }}</button>
            </div>
            <p class="page-control-help">只读取当前 Origin 的 localStorage 和当前顶层标签页 sessionStorage；值默认遮蔽，只在侧栏内存中展示。</p>
            <p v-if="pageStorageError" class="network-error">{{ pageStorageError }}</p>
            <div v-if="pageStorageSnapshot" class="storage-preview">
              <details>
                <summary>localStorage（{{ pageStorageSnapshot.local.length }} 项）</summary>
                <div v-for="entry in pageStorageSnapshot.local" :key="'local:' + entry.key" class="storage-row">
                  <strong>{{ entry.key }}</strong>
                  <code>{{ revealedStorageKeys.has('local:' + entry.key) ? entry.value : '••••••••' }}</code>
                  <button @click="toggleStorageReveal('local:' + entry.key)">{{ revealedStorageKeys.has('local:' + entry.key) ? '隐藏' : '显示' }}</button>
                </div>
              </details>
              <details>
                <summary>sessionStorage（{{ pageStorageSnapshot.session.length }} 项）</summary>
                <div v-for="entry in pageStorageSnapshot.session" :key="'session:' + entry.key" class="storage-row">
                  <strong>{{ entry.key }}</strong>
                  <code>{{ revealedStorageKeys.has('session:' + entry.key) ? entry.value : '••••••••' }}</code>
                  <button @click="toggleStorageReveal('session:' + entry.key)">{{ revealedStorageKeys.has('session:' + entry.key) ? '隐藏' : '显示' }}</button>
                </div>
              </details>
              <p v-if="pageStorageSnapshot.truncated" class="page-control-help">数据已达到 100 KB 上限并截断。</p>
            </div>
          </div>
        </section>
      </details>
    </section>
    </section>

    <template v-else>
    <!-- 发送被配置闸门拦下时必须在对话视图可见，否则用户会以为点击“发送”没有反应。 -->
    <div v-if="chatConfigIssues.length || chatOptionsError" class="banner config-warning" role="alert">
      {{ chatConfigIssues.length ? '配置未完成：' + chatConfigIssues.join('；') : chatOptionsError }}
      <button type="button" class="banner-action" @click="activeTab = 'settings'">去设置</button>
    </div>

    <!-- KV Cache 命中率指示（多轮时 system 前缀命中缓存，输入 token 大幅下降） -->
    <div v-if="usageText" class="usage-hint">{{ usageText }}</div>

    <!-- 提示条 -->
    <div v-if="status === 'error'" class="banner error">
      {{ errorMsg }}
      <div class="banner-hint">
        如果当前页面受浏览器保护，可直接粘贴正文继续对话；模型配置问题请切换到“设置”标签。
      </div>
    </div>
    <div v-else-if="status === 'loading'" class="banner">正在读取当前页面内容…</div>
    <div v-else-if="pageContext" class="banner ok">
      已加载页面正文（约 {{ pageContext.text.length }} 字）作为对话上下文。
    </div>

    <!--
      手动输入上下文：自动读取失败时（Chrome 安全拦截、无 content script、非 http(s) 页等）
      仍能让用户粘贴正文继续对话，实现"任何页面都能聊"。
    -->
    <div v-if="manualMode" class="manual-context">
      <div class="manual-label">{{ manualContextHint }}</div>
      <div class="manual-label">也可以粘贴正文继续对话：</div>
      <textarea
        v-model="manualText"
        class="manual-input"
        rows="6"
        placeholder="粘贴文章正文或要点…（也可粘贴 URL 文本作为参考）"
      ></textarea>
      <button class="manual-btn" :disabled="!manualText.trim()" @click="applyManualContext">用此内容对话</button>
    </div>

    <!-- 消息列表 -->
    <main class="messages" ref="messagesEl">
      <div v-if="messages.length === 0" class="empty">
        问点关于这个网页的问题吧，比如：
        <ul>
          <li @click="usePrompt('用一句话总结这篇文章')">用一句话总结这篇文章</li>
          <li @click="usePrompt('列出文中的关键论点')">列出文中的关键论点</li>
          <li @click="usePrompt('这篇文章的目标读者是谁？')">这篇文章的目标读者是谁？</li>
        </ul>
      </div>

      <div
        v-for="(m, i) in messages"
        :key="i"
        class="msg"
        :class="m.role"
      >
        <div class="bubble">{{ m.content || '…' }}</div>
      </div>

      <section v-if="pendingAgentTool" class="agent-tool-confirm" aria-live="polite">
        <strong>Agent 请求执行浏览器操作</strong>
        <div class="agent-tool-name">{{ agentToolTitle(pendingAgentTool.request) }}</div>
        <p>{{ pendingAgentTool.request.reason }}</p>
        <p class="agent-tool-target">{{ agentToolTarget(pendingAgentTool.request) }}</p>
        <template v-if="pendingAgentTool.request.tool === 'page.click'">
          <p v-if="pendingAgentTool.previewLoading" class="agent-tool-warning">正在读取实际点击目标（不会执行点击）…</p>
          <p v-else-if="pendingAgentTool.previewError" class="agent-tool-error">{{ pendingAgentTool.previewError }}</p>
          <div v-else-if="pendingAgentTool.previewTarget" class="agent-tool-click-preview">
            <strong>实际点击目标</strong>
            <p>{{ pendingAgentTool.previewTarget.tag }} · {{ pendingAgentTool.previewTarget.label || '无可见文字' }}</p>
            <p v-if="pendingAgentTool.previewTarget.href">链接地址：{{ pendingAgentTool.previewTarget.href }}</p>
          </div>
        </template>
        <p class="agent-tool-warning">只有在确认实际目标和影响后才批准。页面点击会再次核对目标，若页面已变化则取消操作。</p>
        <div class="agent-tool-actions">
          <button :disabled="agentToolExecuting || (pendingAgentTool.request.tool === 'page.click' && (pendingAgentTool.previewLoading || !pendingAgentTool.previewTarget))" @click="approveAgentTool">批准并执行</button>
          <button :disabled="agentToolExecuting" @click="rejectAgentTool">拒绝</button>
        </div>
      </section>

      <section v-if="agentToolError" class="agent-tool-error" role="alert">{{ agentToolError }}</section>

      <section v-if="agentCredentialArtifact" class="agent-credential-artifact">
        <strong>{{ agentCredentialArtifact.title }}</strong>
        <p>响应只保存在扩展界面，没有发送给模型。扩展无法验证注册/认证 options 是否由 RP 服务端签发；请只使用可信服务端提供的参数。服务端仍须验证 challenge、origin、RP ID 和签名。</p>
        <details>
          <summary>查看 WebAuthn 响应 JSON</summary>
          <pre>{{ agentCredentialArtifact.json }}</pre>
        </details>
        <button @click="copyAgentCredentialArtifact">{{ agentCredentialCopied ? '已复制' : '复制响应 JSON' }}</button>
      </section>
    </main>

    <!-- 输入区 -->
    <footer class="composer">
      <textarea
        v-model="input"
        enterkeyhint="send"
        autocapitalize="sentences"
        class="input"
        rows="1"
        :placeholder="status === 'ready' ? '输入你的问题…' : '请先加载页面内容'"
        :disabled="status !== 'ready'"
        @keydown.enter.exact.prevent="send"
      ></textarea>
      <button class="send-btn" :disabled="streaming || !canSend" @click="send">
        {{ streaming ? '生成中' : '发送' }}
      </button>
    </footer>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick } from 'vue';
import browser from 'webextension-polyfill';
import { isSidebarSupported } from '@/entrypoints/utils/sidePanel';
import type { PageContext, GetPageContextResponse, NetworkCaptureCommandResponse } from '@/types/messages';
import type { NetworkCapturePreference, NetworkCaptureSnapshot, NetworkRequestRecord } from '@/entrypoints/utils/networkCapture';
import { shouldUseJsonMode, type ChatUsage } from '@/entrypoints/service/chat';
import type { AgentToolRequest } from '@/entrypoints/utils/agentToolProtocol';
import { executeAgentToolInExtension, previewAgentPageClick, type AgentToolArtifact } from '@/entrypoints/utils/agentToolExecution';
import { getChromeDebuggerApi, withDebuggerNotice } from '@/entrypoints/utils/debuggerNotice';
import type { PageActionResult } from '@/entrypoints/utils/pageScriptExecution';
import { getConfig, setConfig, type Config } from '@/entrypoints/utils/config';
import { createChatHistoryKey as historyKey } from './chatHistory';
import { CHAT_API_DEFAULTS, validateChatApiSettings } from '@/entrypoints/service/chatApi';
import { buildChatModelChoices, defaultTranslationModel, isModelForOtherProvider, translationProviderModelChoices } from '@/entrypoints/utils/chatModelChoices';
import { isRemoteChatProvider } from '@/entrypoints/utils/chatRouting';
import { describeRelayFailure } from '@/utils/relayErrors';
import { isHighlightStorageChange } from '@/entrypoints/content/highlightStore';

interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

interface PageCookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  session: boolean;
  expirationDate?: number;
  storeId?: string;
}

interface PageDomSnapshot {
  title: string;
  url: string;
  html: string;
  originalLength: number;
  truncated: boolean;
}

interface PageStorageEntry {
  key: string;
  value: string;
}

interface PageStorageSnapshot {
  local: PageStorageEntry[];
  session: PageStorageEntry[];
  truncated: boolean;
}

interface PageCookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  session: boolean;
  expirationDate?: number;
  storeId?: string;
}

interface PageDomSnapshot {
  title: string;
  url: string;
  html: string;
  originalLength: number;
  truncated: boolean;
}

interface PendingAgentTool {
  requestId: string;
  request: AgentToolRequest;
  previewLoading?: boolean;
  previewError?: string;
  previewTarget?: PageActionResult['target'];
}

const pageContext = ref<PageContext | null>(null);
const resolvedSourceTabId = ref<number | undefined>(undefined);
// 页面控制默认自动运行；用户暂停时才关闭。内部不再拆成多个勾选项。
const pageControlEnabled = ref(true);
const pageDomEnabled = ref(true);
const pageNetworkEnabled = ref(false);
const pageNetworkMode = ref<NetworkCapturePreference>('auto');
const cookiePermissionGranted = ref(false);
const cookieLoading = ref(false);
const cookieError = ref('');
const cookieRecords = ref<PageCookieRecord[]>([]);
const revealedCookieKeys = ref<Set<string>>(new Set());
const pageDomLoading = ref(false);
const pageDomError = ref('');
const pageDomSnapshot = ref<PageDomSnapshot | null>(null);
const pageStorageLoading = ref(false);
const pageStorageError = ref('');
const pageStorageSnapshot = ref<PageStorageSnapshot | null>(null);
const revealedStorageKeys = ref<Set<string>>(new Set());
const webRequestPermissionState = ref<'checking' | 'granted' | 'missing' | 'unsupported'>('checking');
const cookiePermissionState = ref<'checking' | 'granted' | 'missing' | 'unsupported'>('checking');
const networkSnapshot = ref<NetworkCaptureSnapshot>({ active: false, tabId: null, startedAt: null, includeBodies: false, mode: null, requests: [] });
const networkError = ref('');
const selectedNetworkId = ref('');
let pageControlEpoch = 0;
let pageDomEpoch = 0;
let networkPort: browser.Runtime.Port | null = null;
let networkInspectorEnabled = false;
let networkCaptureStartPromise: Promise<void> | null = null;
let networkCaptureStartTabId: number | null = null;
let agentToolHeartbeatTimer: number | null = null;
const selectedNetworkRequest = computed<NetworkRequestRecord | null>(() => networkSnapshot.value.requests.find((item) => item.id === selectedNetworkId.value) ?? networkSnapshot.value.requests[0] ?? null);
const status = ref<'loading' | 'ready' | 'error'>('loading');
const errorMsg = ref('');
const messages = ref<ChatTurn[]>([]);
const input = ref('');
const streaming = ref(false);
const messagesEl = ref<HTMLElement | null>(null);
const lastUsage = ref<ChatUsage | null>(null);
const currentPort = ref<browser.Runtime.Port | null>(null);
// 手动输入上下文模式：自动读取失败时启用，让用户粘贴正文继续对话
const manualMode = ref(false);
const manualText = ref('');
const chatBackend = ref<'translation' | 'remote' | 'workbuddy' | 'opencode' | 'api'>('translation');
const chatProvider = ref<'deepseek' | 'gemini' | 'openai' | 'compatible'>('deepseek');
const chatApiBaseUrl = ref('');
const chatApiKey = ref('');
const previousApiProvider = ref<'deepseek' | 'gemini' | 'openai' | 'compatible'>('deepseek');
const pagePermissionState = ref<'checking' | 'granted' | 'missing' | 'unknown'>('checking');
const debuggerPermissionState = ref<'checking' | 'granted' | 'missing' | 'unsupported' | 'unknown'>('checking');
const chatModel = ref('');
const translationProvider = ref<Config['provider']>('deepseek');
const translationApiKey = ref('');
const translationUseLocalAgent = ref(false);
const translationLocalProvider = ref<Config['localAgentProvider']>('workbuddy');
const activeTab = ref<'chat' | 'highlights' | 'settings'>('chat');

// === 本页高亮管理（"高亮" tab）===
interface HighlightItem { id: string; text: string; inDom: boolean; }
const highlightItems = ref<HighlightItem[]>([]);
const highlightsLoading = ref(false);
const highlightError = ref('');
const highlightBusyId = ref<string | null>(null);
// 并发 loadHighlights 时只让最后一次请求的结果落地，避免旧响应覆盖新列表。
let highlightsRequestSeq = 0;
const chatThinkingMode = ref<'disabled' | 'adaptive' | 'enabled'>('adaptive');
const chatEffort = ref<'low' | 'medium' | 'high' | 'xhigh'>('medium');
const chatSkillIds = ref<string[]>([]);
const remoteServiceToken = ref('');
const availableModels = ref<Array<{ id: string }>>([]);
const modelChoices = computed(() => buildChatModelChoices(availableModels.value, chatModel.value));
const availableSkills = ref<Array<{ id: string; name: string; description: string }>>([]);
const chatOptionsError = ref('');
const pendingAgentTool = ref<PendingAgentTool | null>(null);
const agentToolError = ref('');
const agentToolExecuting = ref(false);
const agentCredentialArtifact = ref<AgentToolArtifact | null>(null);
const agentCredentialCopied = ref(false);


const isFirefox = computed(() => typeof (browser.runtime as any).getBrowserInfo === 'function');
const pageControlSourceLabel = computed(() => {
  try { return pageContext.value?.url ? new URL(pageContext.value.url).host : '无来源页面'; }
  catch { return '无来源页面'; }
});
const translationRouteLabel = computed(() => {
  if (translationUseLocalAgent.value) {
    return `本机 ${translationLocalProvider.value === 'opencode' ? 'OpenCode' : 'Workbuddy'}`;
  }
  return translationProvider.value === 'deepseek'
    ? 'DeepSeek'
    : `服务端 ${translationProvider.value}`;
});

/** Vocal Saga 对话代理支持的后端；与 background.ts 的翻译路由共用同一份判断。 */
const translationRemoteSupported = computed(() => isRemoteChatProvider(translationProvider.value));
const backendSummary = computed(() => chatBackend.value === 'api'
  ? `${chatProvider.value} · ${chatModel.value || '默认模型'}`
  : chatBackend.value === 'translation' ? `沿用翻译 · ${translationRouteLabel.value} · ${chatModel.value || '默认模型'}`
  : chatBackend.value === 'remote' ? 'Vocal Saga' : chatBackend.value === 'workbuddy' ? 'Workbuddy' : chatBackend.value === 'opencode' ? 'OpenCode' : '模型 API');
const translationRouteHint = computed(() => {
  if (translationUseLocalAgent.value) {
    return `复用网页翻译的本机 ${translationLocalProvider.value === 'opencode' ? 'OpenCode' : 'Workbuddy'} 服务和模型，不会切到云端。`;
  }
  if (translationProvider.value === 'deepseek') {
    return '复用网页翻译的服务端地址和 DeepSeek API Key，不需要另填远端 Token。';
  }
  if (translationRemoteSupported.value) {
    return `复用网页翻译的 ${translationProvider.value} 配置和同一个服务端；Key 由服务端托管，无需另填 Vocal Saga Token。服务端需支持匿名限流的 /api/chat/completions。`;
  }
  return `网页翻译使用的 ${translationProvider.value} 目前不能用于网页对话；请改用 DeepSeek、Gemini、OpenRouter、NVIDIA、Cloudflare 或本机服务。`;
});
const chatConfigIssues = computed(() => {
  if (chatBackend.value === 'api') {
    return validateChatApiSettings({
      provider: chatProvider.value,
      baseUrl: chatApiBaseUrl.value,
      apiKey: chatApiKey.value,
      model: chatModel.value,
    });
  }
  if (chatBackend.value === 'remote') return remoteServiceToken.value.trim() ? [] : ['尚未填写 Vocal Saga 远端服务 Token'];
  if (chatBackend.value === 'translation') {
    if (translationUseLocalAgent.value) return [];
    if (translationProvider.value === 'deepseek') {
      return translationApiKey.value.trim() ? [] : ['网页翻译尚未填写 DeepSeek API Key'];
    }
    if (!translationRemoteSupported.value) {
      return [`网页翻译使用的 ${translationProvider.value} 暂不支持网页对话，请改用 DeepSeek、Gemini、OpenRouter、NVIDIA、Cloudflare 或本机服务`];
    }
    return [];
  }
  return [];
});
const pageControlSummary = computed(() => pageControlSourceLabel.value);
const pageToolsSummary = computed(() => `网络 ${networkSnapshot.value.requests.length} 条 · Cookie ${cookieRecords.value.length} 项`);
const hasConfigAlerts = computed(() => chatConfigIssues.value.length > 0 || !!chatOptionsError.value);

const pagePermissionLabel = computed(() => {
  if (pagePermissionState.value === 'unknown') {
    return pageContext.value?.url || resolvedSourceTabId.value != null
      ? '受限页面（无法读取）'
      : '无来源网页';
  }
  return ({
    checking: '检查中',
    granted: '当前站点已授权',
    missing: '未获得全站访问权限',
  } as const)[pagePermissionState.value];
});
/** 手动输入提示要说明当前实际卡在哪一步，不能对无来源页也宣称已尝试三种读取通道。 */
const manualContextHint = computed(() => {
  if (pagePermissionState.value === 'missing') {
    return '扩展尚未获得全站访问权限，请在扩展管理页将网站访问设置为“所有网站”，或粘贴正文继续对话。';
  }
  if (!pageContext.value?.url && resolvedSourceTabId.value == null) {
    return '当前侧栏没有关联到可读取的网页（例如从扩展弹窗直接打开）。请打开一个网页后点“重新加载”，也可以粘贴正文继续对话。';
  }
  if (pagePermissionState.value === 'unknown' && pageContext.value?.url) {
    return `无法自动读取 ${pageContext.value.url} 的正文：脚本注入与 CDP DOM 兜底均未取到内容；本地文件还需要在扩展详情中开启“允许访问文件网址”。可以粘贴正文继续对话。`;
  }
  return '无法自动读取当前网页正文，可以粘贴正文继续对话。';
});
const debuggerPermissionLabel = computed(() => ({
  checking: '检查中', granted: '已授权', missing: '未授权', unsupported: 'Firefox 不支持', unknown: '无法确认',
}[debuggerPermissionState.value]));
const canSend = computed(() => input.value.trim().length > 0 && !!pageContext.value && !streaming.value);

/** KV Cache 命中率摘要：多轮对话时 system 前缀命中缓存，命中率越高越省 token。 */
const usageText = computed(() => {
  const u = lastUsage.value;
  if (!u || u.promptTokens === 0) return '';
  const hitRate = Math.round((u.cacheHitTokens / u.promptTokens) * 100);
  return `KV 缓存命中 ${hitRate}% · 输入 ${u.promptTokens} / 命中 ${u.cacheHitTokens}`;
});


async function saveChatSettings() {
  try {
    await setConfig({
      chatBackend: chatBackend.value,
      chatProvider: chatProvider.value,
      chatApiBaseUrl: chatApiBaseUrl.value.trim(),
      chatApiKey: chatApiKey.value.trim(),
      chatModel: chatModel.value.trim(),
      chatThinkingMode: chatThinkingMode.value,
      chatEffort: chatEffort.value,
      chatSkillIds: [...chatSkillIds.value],
      remoteServiceToken: remoteServiceToken.value.trim(),
    });
  } catch (error) {
    chatOptionsError.value = error instanceof Error ? error.message : '保存对话设置失败';
  }
}

async function loadChatOptions() {
  const config = await getConfig();
  translationProvider.value = config.provider || 'deepseek';
  translationApiKey.value = config.deepseekApiKey || '';
  translationUseLocalAgent.value = !!config.useLocalAgent;
  translationLocalProvider.value = config.localAgentProvider || 'workbuddy';
  const storedBackend = config.chatBackend || 'translation';
  // 旧配置选了远端服务但没填 Token，这条链路从来发不出请求；自动切到可工作的翻译配置。
  chatBackend.value = storedBackend === 'remote' && !config.remoteServiceToken && config.deepseekApiKey
    ? 'translation' : storedBackend;
  if (chatBackend.value !== storedBackend) await setConfig({ chatBackend: chatBackend.value });
  chatProvider.value = config.chatProvider || 'deepseek';
  previousApiProvider.value = chatProvider.value;
  const savedApiBaseUrl = config.chatApiBaseUrl || '';
  chatApiBaseUrl.value = chatProvider.value === 'deepseek' && savedApiBaseUrl === 'https://api.deepseek.com/v1'
    ? CHAT_API_DEFAULTS.deepseek.baseUrl
    : savedApiBaseUrl || CHAT_API_DEFAULTS[chatProvider.value].baseUrl;
  chatApiKey.value = config.chatApiKey || '';
  const savedModel = config.chatModel || '';
  const obsoleteDefaultModel = (chatProvider.value === 'deepseek' && ['deepseek-chat', 'deepseek-flash'].includes(savedModel))
    || (chatProvider.value === 'gemini' && savedModel === 'gemini-2.5-flash');
  const translationModelProvider = translationUseLocalAgent.value
    ? (translationLocalProvider.value === 'opencode' ? 'opencode' : 'workbuddy')
    : translationProvider.value;
  const localAgentModel = config.localAgentModel && config.localAgentModel !== 'auto' ? config.localAgentModel : '';
  const defaultTranslation = translationUseLocalAgent.value
    ? localAgentModel
    : defaultTranslationModel(translationProvider.value);
  chatModel.value = chatBackend.value === 'api'
    ? (!savedModel || obsoleteDefaultModel ? CHAT_API_DEFAULTS[chatProvider.value].model : savedModel)
    : chatBackend.value === 'translation'
      ? (!savedModel || isModelForOtherProvider(savedModel, translationModelProvider)
        ? defaultTranslation : savedModel)
      : savedModel;
  chatThinkingMode.value = config.chatThinkingMode || 'adaptive';
  chatEffort.value = config.chatEffort || 'medium';
  chatSkillIds.value = config.chatSkillIds || [];
  remoteServiceToken.value = config.remoteServiceToken || '';
  await refreshChatOptions();
}

async function refreshChatOptions() {
  availableModels.value = [];
  availableSkills.value = [];
  chatOptionsError.value = '';
  const applyTranslationSuggestions = () => {
    const provider = translationUseLocalAgent.value
      ? (translationLocalProvider.value === 'opencode' ? 'opencode' : 'workbuddy')
      : translationProvider.value;
    availableModels.value = translationProviderModelChoices(provider, chatModel.value)
      .map((id) => ({ id }));
  };
  try {
    if (chatBackend.value === 'api') {
      const defaults = CHAT_API_DEFAULTS[chatProvider.value];
      availableModels.value = defaults.model ? [{ id: defaults.model }] : [];
      return;
    }
    if (chatBackend.value === 'translation' && translationUseLocalAgent.value) {
      await loadLocalAgentOptions(translationLocalProvider.value === 'opencode' ? 'opencode' : 'workbuddy');
      return;
    }
    if (chatBackend.value === 'translation' && translationProvider.value !== 'deepseek') {
      // 服务端 /api/v1/models 只返回 DeepSeek 目录，不能拿来代表其他 Provider。
      applyTranslationSuggestions();
      return;
    }
    if (chatBackend.value === 'remote' || chatBackend.value === 'translation') {
      applyTranslationSuggestions();
      const config = await getConfig();
      const token = chatBackend.value === 'remote'
        ? (remoteServiceToken.value.trim() || config.remoteServiceToken) : '';
      const base = new URL(config.serverUrl || 'https://s.sunxiunan.com/fanyi/page');
      const response = await fetch(new URL('/api/v1/models', base), {
        headers: token ? { Authorization: 'Bearer ' + token } : {},
      });
      if (!response.ok) throw new Error('Vocal Saga 模型目录请求失败：HTTP ' + response.status);
      const data = await response.json() as { data?: Array<{ id?: string }> };
      const catalog = (data.data || []).filter((item): item is { id: string } => typeof item.id === 'string');
      if (chatBackend.value === 'translation') {
        const merged = [...availableModels.value];
        for (const model of catalog) if (!merged.some((item) => item.id === model.id)) merged.push(model);
        availableModels.value = merged;
      } else {
        availableModels.value = catalog;
      }
    } else {
      await loadLocalAgentOptions(chatBackend.value);
    }
  } catch (error) {
    chatOptionsError.value = error instanceof Error ? error.message : String(error);
  }
}

async function loadLocalAgentOptions(provider: 'workbuddy' | 'opencode') {
  const config = await getConfig();
  const base = (config.localAgentUrl || 'http://127.0.0.1:8789').replace(/\/+$/, '');
  const headers: Record<string, string> = config.localAgentToken ? { Authorization: 'Bearer ' + config.localAgentToken } : {};
  const [capabilityResponse, skillResponse] = await Promise.all([
    fetch(base + '/api/agent/capabilities', { headers }),
    fetch(base + '/api/agent/skills', { headers }),
  ]);
  if (!capabilityResponse.ok) throw new Error('Literature Service 能力目录请求失败：HTTP ' + capabilityResponse.status);
  if (!skillResponse.ok) throw new Error('Literature Service Skill 目录请求失败：HTTP ' + skillResponse.status);
  const capabilities = await capabilityResponse.json() as { providers?: Array<{ id: string; models?: Array<{ id: string }> }> };
  const skills = await skillResponse.json() as { skills?: Array<{ id: string; name: string; description: string }> };
  const capability = capabilities.providers?.find((item) => item.id === provider);
  availableModels.value = capability?.models || [];
  availableSkills.value = skills.skills || [];
  if (chatSkillIds.value.some((id) => !availableSkills.value.some((skill) => skill.id === id))) {
    chatSkillIds.value = chatSkillIds.value.filter((id) => availableSkills.value.some((skill) => skill.id === id));
  }
}

async function onRemoteTokenChange() {
  await saveChatSettings();
  await refreshChatOptions();
}

async function onBackendChange() {
  if (chatBackend.value === 'api') {
    const defaults = CHAT_API_DEFAULTS[chatProvider.value];
    chatModel.value = defaults.model;
    chatApiBaseUrl.value = defaults.baseUrl;
  } else if (chatBackend.value === 'translation') {
    // 跟随网页翻译实际 Provider；本机模式跟随本机服务模型。
    const config = await getConfig();
    translationProvider.value = config.provider || 'deepseek';
    translationUseLocalAgent.value = !!config.useLocalAgent;
    translationLocalProvider.value = config.localAgentProvider || 'workbuddy';
    chatModel.value = translationUseLocalAgent.value
      ? (config.localAgentModel && config.localAgentModel !== 'auto' ? config.localAgentModel : '')
      : defaultTranslationModel(translationProvider.value);
  } else {
    chatModel.value = '';
  }
  await saveChatSettings();
  await refreshChatOptions();
}

async function onApiProviderChange() {
  const previousDefaults = CHAT_API_DEFAULTS[previousApiProvider.value];
  const nextDefaults = CHAT_API_DEFAULTS[chatProvider.value];
  if (!chatApiBaseUrl.value || chatApiBaseUrl.value === previousDefaults.baseUrl) {
    chatApiBaseUrl.value = nextDefaults.baseUrl;
  }
  if (!chatModel.value || chatModel.value === previousDefaults.model) {
    chatModel.value = nextDefaults.model;
  }
  previousApiProvider.value = chatProvider.value;
  await saveChatSettings();
  await refreshChatOptions();
}

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
}

function scrollToBottom() {
  nextTick(() => {
    const el = messagesEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

function connectNetworkInspector() {
  if (!networkInspectorEnabled || networkPort) return;
  try {
    const port = browser.runtime.connect({ name: 'network-inspector' });
    networkPort = port;
    port.onMessage.addListener((message: unknown) => {
      const event = message as { type?: string; snapshot?: NetworkCaptureSnapshot };
      if (event.type !== 'snapshot' || !event.snapshot) return;
      networkSnapshot.value = event.snapshot;
      if (!event.snapshot.requests.some((item) => item.id === selectedNetworkId.value)) {
        selectedNetworkId.value = event.snapshot.requests[0]?.id || '';
      }
    });
    port.onDisconnect.addListener(() => {
      if (networkPort !== port) return;
      networkPort = null;
      // Service worker 重启或短暂断连后自动重连；只有用户仍开启网络捕获时才恢复。
      if (networkInspectorEnabled) {
        window.setTimeout(() => {
          if (!networkInspectorEnabled || networkPort) return;
          connectNetworkInspector();
          if (pageControlEnabled.value && pageNetworkEnabled.value) void ensureNetworkCapture();
        }, 800);
      }
    });
  } catch (error) {
    networkError.value = error instanceof Error ? error.message : String(error);
  }
}

/** 网络捕获只在用户从 Page Control 手动打开后启动。 */
async function ensureNetworkCapture() {
  if (!pageControlEnabled.value || !pageNetworkEnabled.value) return;
  const tabId = getCurrentSourceTabId();
  if (tabId == null) return;
  const modeMatches = pageNetworkMode.value === 'auto'
    ? networkSnapshot.value.mode !== null
    : pageNetworkMode.value === 'cdp'
      ? networkSnapshot.value.mode === 'chromium-cdp'
      : networkSnapshot.value.mode === 'chromium-webRequest' || networkSnapshot.value.mode === 'firefox-webRequest';
  if (networkSnapshot.value.active && networkSnapshot.value.tabId === tabId
    && networkSnapshot.value.includeBodies && modeMatches) return;
  if (networkCaptureStartPromise && networkCaptureStartTabId === tabId) return networkCaptureStartPromise;

  networkError.value = '';
  networkCaptureStartTabId = tabId;
  const task = (async () => {
    try {
      const response = await browser.runtime.sendMessage({
        action: 'networkCaptureStart',
        sourceTabId: tabId,
        includeBodies: true,
        preferredMode: pageNetworkMode.value,
      }) as NetworkCaptureCommandResponse;
      if (!response.success) throw new Error(response.error);
      networkSnapshot.value = response.snapshot;
      selectedNetworkId.value = response.snapshot.requests[0]?.id || '';
    } catch (error) {
      networkError.value = error instanceof Error ? error.message : String(error);
      pageNetworkEnabled.value = false;
    }
  })();
  networkCaptureStartPromise = task;
  try {
    await task;
  } finally {
    if (networkCaptureStartPromise === task) {
      networkCaptureStartPromise = null;
      networkCaptureStartTabId = null;
    }
  }
}

function normalizePageUrl(value: string): string {
  const url = new URL(value);
  url.hash = '';
  return url.href;
}

function cookieKey(cookie: PageCookieRecord): string {
  return [cookie.storeId || '', cookie.domain, cookie.path, cookie.name].join('|');
}

function toggleCookieReveal(cookie: PageCookieRecord) {
  const key = cookieKey(cookie);
  const next = new Set(revealedCookieKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  revealedCookieKeys.value = next;
}

function clearCookieSnapshot() {
  cookieRecords.value = [];
  revealedCookieKeys.value = new Set();
  cookieError.value = '';
}

function clearPageSnapshots() {
  pageDomSnapshot.value = null;
  pageStorageSnapshot.value = null;
  revealedStorageKeys.value = new Set();
  pageDomError.value = '';
  pageStorageError.value = '';
}

function toggleStorageReveal(key: string) {
  const next = new Set(revealedStorageKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  revealedStorageKeys.value = next;
}

async function stopNetworkCapture() {
  try {
    const stopped = await browser.runtime.sendMessage({ action: 'networkCaptureStop' }) as NetworkCaptureCommandResponse;
    if (!stopped.success) throw new Error(stopped.error);
    const cleared = await browser.runtime.sendMessage({ action: 'networkCaptureClear' }) as NetworkCaptureCommandResponse;
    if (!cleared.success) throw new Error(cleared.error);
    networkSnapshot.value = cleared.snapshot;
    selectedNetworkId.value = '';
  } catch (error) {
    networkError.value = error instanceof Error ? error.message : String(error);
  }
}

/**
 * 页面控制所需的权限在安装时声明；升级用户如果仍然缺少权限，在第一次点击时
 * 一次性申请全部权限。绝不把 Cookie / 网络 / 站点访问拆成多个勾选项。
 */
let pagePermissionRequested = false;
async function ensurePagePermissionsOnce() {
  if (pagePermissionRequested) return;
  pagePermissionRequested = true;
  const required: Array<'cookies' | 'webRequest' | 'webRequestBlocking'> = ['cookies', 'webRequest'];
  if (isFirefox.value) required.push('webRequestBlocking');
  try {
    const missing: Array<'cookies' | 'webRequest' | 'webRequestBlocking'> = [];
    for (const permission of required) {
      if (!(await browser.permissions.contains({ permissions: [permission] }))) missing.push(permission);
    }
    if (missing.length) await browser.permissions.request({ permissions: missing });
  } catch {
    /* 用户拒绝或浏览器不支持时，页面读取与对话仍然可用。 */
  }
  await refreshPermissionStatus();
}

async function onPageControlChange() {
  if (pageControlEnabled.value) {
    pageDomEnabled.value = true;
    await refreshPermissionStatus();
    return;
  }
  pageControlEpoch += 1;
  pageDomEpoch += 1;
  if (pendingAgentTool.value?.request.tool.startsWith('page.')) rejectAgentTool();
  pageDomEnabled.value = false;
  pageNetworkEnabled.value = false;
  clearCookieSnapshot();
  clearPageSnapshots();
  await stopNetworkCapture();
}

async function togglePageControl() {
  pageControlEnabled.value = !pageControlEnabled.value;
  if (pageControlEnabled.value) {
    await ensurePagePermissionsOnce();
    await onPageControlChange();
    return;
  }
  await onPageControlChange();
}

async function toggleNetworkCapture() {
  if (pageNetworkEnabled.value) {
    pageNetworkEnabled.value = false;
    await stopNetworkCapture();
    return;
  }
  if (!pageControlEnabled.value) {
    pageControlEnabled.value = true;
    pageDomEnabled.value = true;
  }
  pageNetworkEnabled.value = true;
  networkError.value = '';
  await ensureNetworkCapture();
  if (!networkSnapshot.value.active || networkError.value) pageNetworkEnabled.value = false;
}

async function readSiteCookies() {
  const requestEpoch = pageControlEpoch;
  const pageUrl = pageContext.value?.url || '';
  const tabId = getCurrentSourceTabId();
  if (!pageControlEnabled.value || !pageUrl || tabId == null) return;

  let parsed: URL;
  try {
    parsed = new URL(pageUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Cookie API 仅支持 HTTP(S) 网页。');
    }
  } catch (error) {
    cookieError.value = error instanceof Error ? error.message : String(error);
    return;
  }

  cookieLoading.value = true;
  cookieError.value = '';
  // 权限通常是安装期声明的；旧安装缺少时才在当前点击中一次性补授权。
  try {
    const hasPermission = await browser.permissions.contains({ permissions: ['cookies'] });
    if (!hasPermission) {
      const granted = await browser.permissions.request({ permissions: ['cookies'] });
      if (!granted) throw new Error('未授予 Cookie 访问权限。');
    }
    if (requestEpoch !== pageControlEpoch || !pageControlEnabled.value) return;
    cookiePermissionGranted.value = true;
    cookiePermissionState.value = 'granted';

    const tab = await browser.tabs.get(tabId);
    if (!tab.url || normalizePageUrl(tab.url) !== normalizePageUrl(pageUrl)) {
      throw new Error('来源标签页已导航到其他地址，请重新加载网页上下文后再读取 Cookie。');
    }
    const hostGranted = await browser.permissions.contains({ origins: [parsed.origin + '/*'] });
    if (!hostGranted) {
      throw new Error('当前站点的访问权限未授予。请在浏览器扩展设置中允许访问此站点。');
    }
    const cookieApi = (browser as any).cookies;
    if (typeof cookieApi?.getAll !== 'function') throw new Error('当前浏览器未提供 Cookies API。');
    const result = await cookieApi.getAll({ url: pageUrl }) as PageCookieRecord[];
    if (requestEpoch !== pageControlEpoch || !pageControlEnabled.value) return;
    cookieRecords.value = result.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite,
      session: cookie.session,
      expirationDate: cookie.expirationDate,
      storeId: cookie.storeId,
    }));
    revealedCookieKeys.value = new Set();
  } catch (error) {
    cookieError.value = error instanceof Error ? error.message : String(error);
  } finally {
    cookieLoading.value = false;
  }
}

function clearCookieAccess() {
  clearCookieSnapshot();
}

async function capturePageDom() {
  const requestEpoch = pageDomEpoch;
  const pageUrl = pageContext.value?.url || '';
  const tabId = getCurrentSourceTabId();
  if (!pageControlEnabled.value || !pageDomEnabled.value || !pageUrl || tabId == null) return;

  pageDomLoading.value = true;
  pageDomError.value = '';
  pageDomSnapshot.value = null;
  try {
    const tab = await browser.tabs.get(tabId);
    if (!tab.url || normalizePageUrl(tab.url) !== normalizePageUrl(pageUrl)) {
      throw new Error('来源标签页已导航，请先重新加载页面上下文。');
    }
    const results = await browser.scripting.executeScript({
      target: { tabId },
      func: () => {
        const html = document.documentElement?.outerHTML || '';
        const limit = 300 * 1024;
        const bytes = new TextEncoder().encode(html);
        return {
          title: document.title,
          url: location.href,
          html: bytes.byteLength > limit
            ? new TextDecoder().decode(bytes.subarray(0, limit))
            : html,
          originalLength: bytes.byteLength,
          truncated: bytes.byteLength > limit,
        };
      },
    });
    const snapshot = results[0]?.result as PageDomSnapshot | undefined;
    if (!snapshot) throw new Error('浏览器没有返回 DOM 快照。');
    if (requestEpoch !== pageDomEpoch || !pageControlEnabled.value || !pageDomEnabled.value) return;
    pageDomSnapshot.value = snapshot;
  } catch (error) {
    pageDomError.value = error instanceof Error ? error.message : String(error);
  } finally {
    pageDomLoading.value = false;
  }
}
function networkLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host + parsed.pathname + parsed.search;
  } catch {
    return url;
  }
}

function getSourceTabId(): number | undefined {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('sourceTabId');
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/** Firefox desktop sidebar is window-scoped and has no sourceTabId URL; use the tab selected by background. */
function getCurrentSourceTabId(): number | undefined {
  return resolvedSourceTabId.value ?? getSourceTabId();
}

function isReadableTabUrl(url?: string): boolean {
  return !!url && /^(https?|file):\/\//i.test(url);
}

let sourceTabRefreshTimer: ReturnType<typeof setTimeout> | undefined;
// 标签页快速切换/导航时，旧请求的响应不得覆盖新页面。
let contextRequestSeq = 0;

/**
 * 侧栏窗口级（Firefox）时跟随当前激活的标签页。
 * 不打断进行中的生成或待确认的工具调用，避免把在途对话换掉。
 */
async function followActiveTab(tabId: number): Promise<void> {
  if (streaming.value || pendingAgentTool.value) return;
  if (tabId === resolvedSourceTabId.value) return;
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab || !isReadableTabUrl(tab.url)) return;
  await loadContext(tabId);
  if (activeTab.value === 'highlights') void loadHighlights();
}

async function onSidebarTabActivated(info: { tabId: number; windowId: number }): Promise<void> {
  if (!isFirefox.value) return;
  try {
    const current = await browser.windows?.getCurrent();
    // 多窗口时只跟随侧栏所在窗口的标签页。
    if (current?.id != null && info.windowId !== current.id) return;
  } catch {
    /* 无法确定窗口时退回跟随 */
  }
  void followActiveTab(info.tabId);
}

/** 来源标签页导航到新 URL（含 SPA 路由）时刷新上下文，避免继续聊旧页面。 */
function onSourceTabUpdated(tabId: number, changeInfo: { status?: string; url?: string }): void {
  if (tabId !== resolvedSourceTabId.value) return;
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  if (streaming.value || pendingAgentTool.value) return;
  if (sourceTabRefreshTimer) clearTimeout(sourceTabRefreshTimer);
  // SPA 路由更新时 status 不一定变 complete；等 400ms 让 DOM 稳定后再取正文。
  sourceTabRefreshTimer = setTimeout(() => {
    sourceTabRefreshTimer = undefined;
    void browser.tabs.get(tabId).then((tab) => {
      if (!tab?.url || !isReadableTabUrl(tab.url)) return;
      if (tab.url === pageContext.value?.url) return;
      return loadContext(tabId).then(() => {
        if (activeTab.value === 'highlights') void loadHighlights();
      });
    }).catch(() => undefined);
  }, 400);
}

/** 把高亮管理消息经 background 转发给目标页的 content script。 */
async function sendHighlightMessage<T>(message: Record<string, unknown>): Promise<T> {
  const tabId = getCurrentSourceTabId();
  if (tabId == null) throw new Error('找不到来源页面，无法管理高亮');
  let resp: { success: boolean; response?: unknown; error?: string };
  try {
    resp = (await browser.runtime.sendMessage({
      action: 'relayToContent',
      tabId,
      message,
    })) as { success: boolean; response?: unknown; error?: string };
  } catch (error) {
    throw new Error(describeRelayFailure(error, pageContext.value?.url).message);
  }
  if (!resp.success) throw new Error(describeRelayFailure(resp.error ?? 'relay failed', pageContext.value?.url).message);
  return resp.response as T;
}

async function loadHighlights(): Promise<void> {
  const tabId = getCurrentSourceTabId();
  if (tabId == null) {
    highlightsRequestSeq += 1;
    highlightItems.value = [];
    highlightError.value = '当前没有可读取的网页。';
    return;
  }
  const requestId = ++highlightsRequestSeq;
  highlightsLoading.value = true;
  highlightError.value = '';
  try {
    const items = await sendHighlightMessage<HighlightItem[] | null>({ action: 'listHighlights' });
    if (requestId !== highlightsRequestSeq) return;
    highlightItems.value = Array.isArray(items) ? items : [];
  } catch (error) {
    if (requestId !== highlightsRequestSeq) return;
    highlightItems.value = [];
    highlightError.value = error instanceof Error ? error.message : '读取高亮失败';
  } finally {
    if (requestId === highlightsRequestSeq) highlightsLoading.value = false;
  }
}

async function removeHighlight(id: string): Promise<void> {
  highlightBusyId.value = id;
  try {
    await sendHighlightMessage({ action: 'removeHighlight', id });
    highlightItems.value = highlightItems.value.filter((item) => item.id !== id);
  } catch (error) {
    highlightError.value = error instanceof Error ? error.message : '删除高亮失败';
  } finally {
    highlightBusyId.value = null;
  }
}

async function jumpToHighlight(id: string): Promise<void> {
  highlightBusyId.value = id;
  try {
    const found = await sendHighlightMessage<boolean>({ action: 'jumpToHighlight', id });
    if (found) highlightError.value = '';
    else highlightError.value = '这条高亮已不在当前页面，可能页面内容已变化。';
  } catch (error) {
    highlightError.value = error instanceof Error ? error.message : '定位高亮失败';
  } finally {
    highlightBusyId.value = null;
  }
}

/** 页面划词创建/删除高亮后立即刷新列表；避免用户停在“高亮”tab 时看不到刚加的标注。 */
function onHighlightStorageChanged(
  changes: Record<string, { newValue?: unknown; oldValue?: unknown }>,
  areaName: string,
): void {
  if (!isHighlightStorageChange(changes, areaName)) return;
  if (activeTab.value === 'highlights') void loadHighlights();
}

/** 切到高亮 tab 时刷新列表，保证与页面当前状态一致。 */
function openHighlightsTab(): void {
  activeTab.value = 'highlights';
  void loadHighlights();
}

function reloadContext() {
  void loadContext();
}

async function loadContext(preferredTabId?: number, restoreHistory = true) {
  const requestId = ++contextRequestSeq;
  // 记录切换前的页面身份，用于判断是否真的换了页。
  const previousTabId = resolvedSourceTabId.value;
  const previousPageUrl = pageContext.value?.url;
  pageControlEpoch += 1;
  pageDomEpoch += 1;
  resolvedSourceTabId.value = preferredTabId ?? getSourceTabId();
  if (networkSnapshot.value.active && networkSnapshot.value.tabId !== resolvedSourceTabId.value) {
    await stopNetworkCapture();
  }
  clearCookieSnapshot();
  clearPageSnapshots();
  status.value = 'loading';
  errorMsg.value = '';
  pageContext.value = null;
  manualMode.value = false;
  manualText.value = '';
  try {
    const resp = (await browser.runtime.sendMessage({
      action: 'getPageContext',
      sourceTabId: preferredTabId ?? getSourceTabId(),
    })) as GetPageContextResponse;
    if (requestId !== contextRequestSeq) return;
    if (resp.success) {
      const nextTabId = resp.tabId ?? getSourceTabId();
      // 页面已切换时清空对话，避免旧页面的消息显示在新页面上、
      // 并被 saveHistory 写到新页面的历史 key 下（下次打开就串页）。
      // restoreHistory=false 是工具执行中的目标页切换，必须保留在途对话。
      if (restoreHistory && (previousPageUrl !== resp.context.url || previousTabId !== nextTabId)) {
        messages.value = [];
        lastUsage.value = null;
      }
      pageContext.value = resp.context;
      resolvedSourceTabId.value = nextTabId;
      // 页面控制随页面上下文自动启用；用户暂停后不再自动打开。
      if (pageControlEnabled.value) pageDomEnabled.value = true;
      clearCookieSnapshot();
      clearPageSnapshots();
      void refreshPermissionStatus();
      void ensureNetworkCapture();
      // Firefox's desktop sidebar has no sourceTabId query parameter. Once
      // background resolves the active page, try restoring that tab's history.
      const restored = restoreHistory ? await loadHistory() : false;
      if (requestId !== contextRequestSeq) return;
      status.value = 'ready';
      if (!restored) void saveHistory();
    } else {
      // 自动读取失败（Chrome 安全拦截 / 无 content script / 非普通网页）→ 启用手动输入兜底
      errorMsg.value = resp.error;
      status.value = 'error';
      manualMode.value = true;
      void refreshPermissionStatus();
    }
  } catch (e) {
    if (requestId !== contextRequestSeq) return;
    errorMsg.value = e instanceof Error ? e.message : '加载失败';
    status.value = 'error';
    manualMode.value = true;
    void refreshPermissionStatus();
  }
}

/** 将用户手动粘贴的内容作为对话上下文，绕过任何"无法读取原页"的情形。 */
function applyManualContext() {
  const text = manualText.value.trim();
  if (!text) return;
  pageContext.value = {
    title: '手动输入的内容',
    url: '',
    text,
  };
  manualMode.value = false;
  manualText.value = '';
  status.value = 'ready';
  void saveHistory();
}

const HISTORY_PREFIX = 'chatHistory:';

function historyStore() {
  return (browser.storage as { session?: typeof browser.storage } & typeof browser.storage).session ?? browser.storage;
}

/** 把当前对话存到 session；同一 tab 的不同 URL 使用不同记录。 */
async function saveHistory() {
  const sid = getCurrentSourceTabId();
  const context = pageContext.value;
  if (sid == null || !context) return;
  const store = historyStore();
  try {
    await store.set({
      [historyKey(sid, context.url)]: {
        pageContext: context,
        messages: messages.value.map((m) => ({ role: m.role, content: m.content })),
        usage: lastUsage.value,
        savedAt: Date.now(),
      },
    });
  } catch {
    /* storage 不可用时忽略 */
  }
}

/** 仅恢复当前标签页当前 URL 的历史，绝不把上一页面的对话带到新页面。 */
async function loadHistory(): Promise<boolean> {
  const sid = getCurrentSourceTabId();
  if (sid == null) return false;
  const store = historyStore();
  try {
    const tab = await browser.tabs.get(sid);
    const url = tab.url || '';
    const key = historyKey(sid, url);
    const result = (await store.get(key)) as Record<string, any> | undefined;
    const data = result?.[key];
    if (data && Array.isArray(data.messages) && data.messages.length > 0
      && data.pageContext && historyKey(sid, data.pageContext.url || '') === key) {
      pageContext.value = data.pageContext as PageContext;
      messages.value = data.messages as ChatTurn[];
      lastUsage.value = (data.usage as ChatUsage) ?? null;
      return true;
    }

    // 兼容升级前按 tabId 保存的历史，但必须先核对 URL，避免跨页面串话。
    const legacyKey = HISTORY_PREFIX + sid;
    const legacyResult = (await store.get(legacyKey)) as Record<string, any> | undefined;
    const legacy = legacyResult?.[legacyKey];
    if (legacy?.pageContext && historyKey(sid, legacy.pageContext.url || '') === key
      && Array.isArray(legacy.messages) && legacy.messages.length > 0) {
      pageContext.value = legacy.pageContext as PageContext;
      messages.value = legacy.messages as ChatTurn[];
      lastUsage.value = (legacy.usage as ChatUsage) ?? null;
      await store.set({ [key]: legacy });
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** 初始化：先读当前页面对应的历史；没有匹配记录才重新提取正文。 */
async function initChat() {
  const restored = await loadHistory();
  if (restored && pageContext.value) {
    status.value = 'ready';
    if (pageControlEnabled.value) pageDomEnabled.value = true;
    void refreshPermissionStatus();
    void ensureNetworkCapture();
  } else {
    await loadContext();
  }
}

function usePrompt(text: string) {
  input.value = text;
  const ta = document.querySelector('.input') as HTMLTextAreaElement | null;
  ta?.focus();
}

/**
 * 清空当前对话（断开在途流式请求 + 重置消息）。
 * - 桌面侧栏（Chrome sidePanel / Firefox sidebarAction）：浏览器原生 × 关闭面板，
 *   这里的 × 语义为"清空对话、重新开始"，保持面板常驻、可立即再聊。
 * - 移动端（Firefox Android，无侧栏）：对话以标签页打开，× 直接关掉该标签页，
 *   否则会留一个空白标签。Chrome 侧栏下 tabs.getCurrent() 返回 undefined，不会误关。
 */
async function clearChat() {
  // 先断开对话端口，background 会 abort 在途请求（不再浪费配额）。
  // disconnectPort 会先清空 currentPort，端口 onDisconnect 里的状态复位因此不会执行，
  // 必须在这里显式复位，否则清空后界面永久停在“生成中”、无法再发送。
  disconnectPort();
  streaming.value = false;
  agentToolExecuting.value = false;
  messages.value = [];
  input.value = '';
  lastUsage.value = null;
  pendingAgentTool.value = null;
  agentToolError.value = '';
  agentCredentialArtifact.value = null;
  agentCredentialCopied.value = false;
  void saveHistory();

  // 不支持侧栏的环境（Firefox Android 等）：聊天是独立标签页，× 关掉它
  if (!isSidebarSupported()) {
    try {
      const tab = await browser.tabs.getCurrent();
      if (tab?.id != null) {
        await browser.tabs.remove(tab.id);
        return;
      }
    } catch {
      /* 关闭失败（如权限/竞态）则保持页面，用户可手动关标签或点"重新加载" */
    }
  }
}

/** 断开对话端口（关闭/卸载时调用），让 background 中断在途流式请求。 */
function stopAgentToolHeartbeat() {
  if (agentToolHeartbeatTimer != null) {
    window.clearInterval(agentToolHeartbeatTimer);
    agentToolHeartbeatTimer = null;
  }
}

function startAgentToolHeartbeat(port: browser.Runtime.Port) {
  stopAgentToolHeartbeat();
  agentToolHeartbeatTimer = window.setInterval(() => {
    if (currentPort.value !== port) {
      stopAgentToolHeartbeat();
      return;
    }
    try {
      // Sending a message (rather than merely keeping a Port open) renews
      // activity for MV3 service workers while the user reviews the request.
      port.postMessage({ type: 'tool_heartbeat' });
    } catch {
      stopAgentToolHeartbeat();
    }
  }, 20000);
}

function disconnectPort() {
  stopAgentToolHeartbeat();
  const port = currentPort.value;
  if (!port) return;
  currentPort.value = null;
  try {
    // 面板卸载 / 对方断开时 Chrome 已自动断开端口，再次 disconnect 会抛
    // "Illegal invocation: Function must be called on an object of type Port"，
    // 这里吞掉即可（断开已是目标状态，幂等）。
    port.disconnect();
  } catch {
    /* 端口已被 Chrome 自动断开，忽略 */
  }
}

async function send() {
  const question = input.value.trim();
  if (!question || !pageContext.value || streaming.value) return;
  const jsonMode = shouldUseJsonMode(question);
  if (chatConfigIssues.value.length) {
    chatOptionsError.value = '请先补全配置：' + chatConfigIssues.value.join('；');
    return;
  }
  chatOptionsError.value = '';
  if (chatBackend.value === 'api') {
    try {
      const endpoint = new URL(chatApiBaseUrl.value.trim() || CHAT_API_DEFAULTS[chatProvider.value].baseUrl);
      const originPattern = `${endpoint.protocol}//${endpoint.host}/*`;
      // 主机权限由 Manifest 的 <all_urls> 统一授予；不再在发送消息时逐个申请 API 域名。
      const granted = await browser.permissions.contains({ origins: [originPattern] });
      if (!granted) {
        chatOptionsError.value = `扩展尚未获得全站访问权限，无法访问模型 API 主机：${endpoint.host}。请在扩展管理页将网站访问设置为“所有网站”。`;
        return;
      }
    } catch (error) {
      chatOptionsError.value = error instanceof Error ? error.message : '无法检查模型 API 主机权限';
      return;
    }
  }

  // 确保刚刚编辑的 Provider / API Key / Model 已写入 storage，再由 background 读取。
  await saveChatSettings();

  // 把当前问题追加进历史，连同之前的多轮对话一起发给模型
  const history = [
    ...messages.value.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user' as const, content: question },
  ];

  messages.value.push({ role: 'user', content: question });
  // push 后再从数组取回元素：拿到的是 Vue 的响应式代理。
  // 若继续持有 push 前的原始对象，Vue 3 收不到属性变更通知，
  // 流式 partial 不会实时渲染，气泡只在结束时一次性更新。
  messages.value.push({ role: 'assistant', content: '' });
  const assistantTurn: ChatTurn = messages.value[messages.value.length - 1]!;
  input.value = '';
  lastUsage.value = null;
  streaming.value = true;
  scrollToBottom();

  const port = browser.runtime.connect({ name: 'chat' });
  currentPort.value = port;
  port.onDisconnect.addListener(() => {
    // Background service worker 重启或端口意外断开时，不能让 UI 永久停留在生成中。
    if (currentPort.value !== port) return;
    stopAgentToolHeartbeat();
    currentPort.value = null;
    if (streaming.value) {
      pendingAgentTool.value = null;
      agentToolExecuting.value = false;
      assistantTurn.content = assistantTurn.content || '⚠️ 对话连接意外中断，请重试。';
      streaming.value = false;
      void saveHistory();
    }
  });
  port.onMessage.addListener((msg: unknown) => {
    const m = msg as {
      type?: string;
      text?: string;
      message?: string;
      usage?: ChatUsage;
      requestId?: string;
      request?: AgentToolRequest;
    };
    if (m.type === 'tool_request' && typeof m.requestId === 'string' && m.request) {
      if (m.request.tool.startsWith('page.')
        && (!pageControlEnabled.value || !pageDomEnabled.value)) {
        assistantTurn.content = 'Page Control 的网页读取与操作已关闭，本次页面工具请求已拒绝。';
        if (currentPort.value === port) {
          port.postMessage({
            type: 'tool_result',
            requestId: m.requestId,
            approved: false,
            summary: 'Page Control 当前关闭。不要重试 page.* 工具，继续使用已有页面上下文回答。',
          });
        }
        scrollToBottom();
        return;
      }
      const pending: PendingAgentTool = {
        requestId: m.requestId,
        request: m.request,
        ...(m.request.tool === 'page.click' ? { previewLoading: true } : {}),
      };
      // 确认框在对话页内；用户可能正停在其他 tab，切回来才能看到并批准，
      // 否则对话会在 background 等待 tool_result 时无声挂起。
      activeTab.value = 'chat';
      pendingAgentTool.value = pending;
      startAgentToolHeartbeat(port);
      assistantTurn.content = '等待确认浏览器操作：' + agentToolTitle(m.request);
      scrollToBottom();
      if (m.request.tool === 'page.click') void prepareAgentToolPreview(pending);
    } else if (m.type === 'partial' && typeof m.text === 'string') {
      assistantTurn.content = m.text;
      scrollToBottom();
    } else if (m.type === 'usage' && m.usage) {
      // 实时更新缓存命中率（多轮时随 system 前缀命中而升高）
      lastUsage.value = m.usage;
    } else if (m.type === 'done') {
      if (m.usage) lastUsage.value = m.usage;
      stopAgentToolHeartbeat();
      pendingAgentTool.value = null;
      streaming.value = false;
      disconnectPort();
      void saveHistory();
      scrollToBottom();
    } else if (m.type === 'error') {
      assistantTurn.content = '⚠️ ' + (m.message || '对话出错');
      stopAgentToolHeartbeat();
      pendingAgentTool.value = null;
      streaming.value = false;
      disconnectPort();
      void saveHistory();
      scrollToBottom();
    }
  });
  port.postMessage({
    type: 'chat',
    context: pageContext.value,
    history,
    jsonMode,
    backend: chatBackend.value,
    model: chatModel.value.trim(),
    thinkingMode: chatThinkingMode.value,
    effort: chatEffort.value,
    skillIds: chatSkillIds.value,
    remoteServiceToken: remoteServiceToken.value.trim(),
    pageControlEnabled: pageControlEnabled.value && pageDomEnabled.value,
  });
}

function agentToolTitle(request: AgentToolRequest): string {
  const labels: Record<AgentToolRequest['tool'], string> = {
    'page.inspect': '读取页面可见内容',
    'page.find': '查找页面文字',
    'page.highlight': '定位并选中文字',
    'page.scroll': '滚动到页面元素',
    'page.click': '点击页面按钮或链接',
    'browser.containers.list': '读取 Firefox 容器列表',
    'browser.containers.open': '在 Firefox 容器中打开标签页',
    'webauthn.capability': '检查 Passkey 支持情况',
    'webauthn.create': '创建 Passkey',
    'webauthn.get': '使用 Passkey 认证',
  };
  return labels[request.tool];
}

function agentToolTarget(request: AgentToolRequest): string {
  const args = request.arguments;
  switch (request.tool) {
    case 'page.inspect': return args.selector ? `CSS selector：${String(args.selector)}` : '当前来源页面的可见正文';
    case 'page.find':
    case 'page.highlight': return `文字：${String(args.text)}`;
    case 'page.scroll': return `CSS selector：${String(args.selector)}`;
    case 'page.click': return `请求匹配 CSS selector：${String(args.selector)}`;
    case 'browser.containers.list': return '读取容器名称、颜色和图标，不读取 Cookie 内容';
    case 'browser.containers.open': return `容器：${String(args.identityName)}；URL：${String(args.url)}`;
    case 'webauthn.capability': return '检查当前浏览器扩展页面的 WebAuthn API 和版本支持';
    case 'webauthn.create': {
      const options = args.options as any;
      const user = options?.user || {};
      return `RP ID：${String(options?.rp?.id || '')}；账户：${String(user.displayName || user.name || '未提供账户名称')}；使用服务端注册 challenge`;
    }
    case 'webauthn.get': return `RP ID：${String((args.options as any)?.rpId || '')}；使用已提供的服务端认证 challenge`;
  }
  return '';
}

async function prepareAgentToolPreview(pending: PendingAgentTool) {
  const tabId = getCurrentSourceTabId();
  if (tabId == null) {
    if (pendingAgentTool.value?.requestId === pending.requestId) {
      pendingAgentTool.value.previewLoading = false;
      pendingAgentTool.value.previewError = '没有可用的来源标签页，无法预览点击目标';
    }
    return;
  }
  try {
    const result = await previewAgentPageClick(
      tabId,
      String(pending.request.arguments.selector),
      pageContext.value?.url || undefined,
      browser,
    );
    if (pendingAgentTool.value?.requestId !== pending.requestId) return;
    pendingAgentTool.value.previewLoading = false;
    if (!result.ok || !result.target) {
      pendingAgentTool.value.previewError = result.message || '无法确认实际点击目标，已禁止执行';
    } else {
      pendingAgentTool.value.previewTarget = result.target;
    }
  } catch (error) {
    if (pendingAgentTool.value?.requestId !== pending.requestId) return;
    pendingAgentTool.value.previewLoading = false;
    pendingAgentTool.value.previewError = error instanceof Error ? error.message : String(error);
  }
}

async function waitForTabComplete(tabId: number, timeoutMs = 20000): Promise<void> {
  const current = await browser.tabs.get(tabId);
  if (current.status === 'complete') return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timeoutId: number | undefined;
    const listener = (updatedTabId: number, changeInfo: { status?: string }) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') finish();
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timeoutId != null) window.clearTimeout(timeoutId);
      browser.tabs.onUpdated.removeListener(listener as any);
      if (error) reject(error);
      else resolve();
    };
    browser.tabs.onUpdated.addListener(listener as any);
    timeoutId = window.setTimeout(() => finish(new Error('等待新标签页加载超时')), timeoutMs);
    // Re-check after registering to avoid missing a fast completion event.
    void browser.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete') finish();
    }).catch((error) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}

async function approveAgentTool() {
  const pending = pendingAgentTool.value;
  const port = currentPort.value;
  if (!pending || !port || agentToolExecuting.value) return;
  if (pending.request.tool.startsWith('page.')
    && (!pageControlEnabled.value || !pageDomEnabled.value)) {
    stopAgentToolHeartbeat();
    pendingAgentTool.value = null;
    port.postMessage({
      type: 'tool_result',
      requestId: pending.requestId,
      approved: false,
      summary: 'Page Control 的网页 DOM 读取/操作能力当前处于关闭状态。请先在 Page Control 中启用后再请求页面工具。',
    });
    return;
  }
  agentToolExecuting.value = true;
  agentToolError.value = '';
  try {
    // This is called directly from the user's click. WebAuthn and optional
    // permission requests need the transient user-activation context.
    // page.* 工具执行期间短暂 attach debugger，让 Chrome 弹出原生的"正在调试此
    // 浏览器"提示条；网络捕获已占用同一标签页的 CDP 时跳过，避免重复 attach。
    const pageToolTabId = getCurrentSourceTabId();
    const runTool = () => executeAgentToolInExtension(
      pending.request,
      pageToolTabId,
      browser,
      pageContext.value?.url || undefined,
      pending.previewTarget,
    );
    const outcome = pending.request.tool.startsWith('page.')
      ? await withDebuggerNotice(runTool, {
        tabId: pageToolTabId,
        api: getChromeDebuggerApi(),
        cdpAlreadyAttached: networkSnapshot.value.active
          && networkSnapshot.value.mode === 'chromium-cdp'
          && networkSnapshot.value.tabId === pageToolTabId,
        minVisibleMs: 900,
      })
      : await runTool();
    if (outcome.sourceTabId != null) {
      // The tab was created inside a Firefox container. Make it the new chat target
      // and refresh the page context before allowing subsequent tools in this turn.
      resolvedSourceTabId.value = outcome.sourceTabId;
      try {
        await waitForTabComplete(outcome.sourceTabId);
        // Keep the in-flight conversation in memory; do not replace it with
        // another tab's persisted chat history while this turn is awaiting tools.
        await loadContext(outcome.sourceTabId, false);
      } catch (error) {
        agentToolError.value = error instanceof Error ? error.message : String(error);
      }
    }
    if (outcome.artifact) {
      agentCredentialArtifact.value = outcome.artifact;
      agentCredentialCopied.value = false;
    }
    if (currentPort.value === port) {
      port.postMessage({
        type: 'tool_result',
        requestId: pending.requestId,
        approved: true,
        summary: outcome.summary,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    agentToolError.value = message;
    if (currentPort.value === port) {
      port.postMessage({
        type: 'tool_result',
        requestId: pending.requestId,
        approved: true,
        summary: '工具已获用户批准，但执行失败：' + message,
      });
    }
  } finally {
    stopAgentToolHeartbeat();
    pendingAgentTool.value = null;
    agentToolExecuting.value = false;
  }
}

function rejectAgentTool() {
  const pending = pendingAgentTool.value;
  const port = currentPort.value;
  if (!pending || !port || agentToolExecuting.value) return;
  stopAgentToolHeartbeat();
  pendingAgentTool.value = null;
  port.postMessage({
    type: 'tool_result',
    requestId: pending.requestId,
    approved: false,
    summary: '用户拒绝执行该操作。不要再次请求相同操作。',
  });
}

async function copyAgentCredentialArtifact() {
  if (!agentCredentialArtifact.value) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(agentCredentialArtifact.value.json);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = agentCredentialArtifact.value.json;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      textarea.remove();
      if (!copied) throw new Error('当前浏览器不支持复制，请展开后手动复制 JSON');
    }
    agentCredentialCopied.value = true;
  } catch (error) {
    agentToolError.value = error instanceof Error ? error.message : String(error);
  }
}

async function refreshPermissionStatus() {
  pagePermissionState.value = 'checking';
  debuggerPermissionState.value = 'checking';
  webRequestPermissionState.value = 'checking';
  cookiePermissionState.value = 'checking';
  try {
    debuggerPermissionState.value = isFirefox.value
      ? 'unsupported'
      : await browser.permissions.contains({ permissions: ['debugger'] }) ? 'granted' : 'missing';
    webRequestPermissionState.value = await browser.permissions.contains({ permissions: ['webRequest'] })
      ? 'granted' : 'missing';
    cookiePermissionState.value = await browser.permissions.contains({ permissions: ['cookies'] })
      ? 'granted' : 'missing';
    cookiePermissionGranted.value = cookiePermissionState.value === 'granted';

    const tabId = getCurrentSourceTabId();
    const tab = tabId == null ? null : await browser.tabs.get(tabId).catch(() => null);
    const rawUrl = tab?.url || pageContext.value?.url || '';
    if (!rawUrl) {
      // 没有来源页（正文读取失败的兜底页 / 侧栏刚打开）时必须落到 unknown，
      // 否则 pagePermissionState 永久停在 checking，标题栏一直显示「检查中」。
      pagePermissionState.value = 'unknown';
      return;
    }

    const pageUrl = new URL(rawUrl);
    if (pageUrl.protocol === 'file:') {
      pagePermissionState.value = 'unknown';
    } else if (pageUrl.protocol === 'http:' || pageUrl.protocol === 'https:') {
      pagePermissionState.value = await browser.permissions.contains({
        origins: [pageUrl.origin + '/*'],
        permissions: ['scripting'],
      }) ? 'granted' : 'missing';
    } else {
      // 这是页面读取提示，不是模型/权限目录错误，不能塞进 chatOptionsError 的红色配置横幅。
      pagePermissionState.value = 'unknown';
    }
  } catch {
    pagePermissionState.value = 'unknown';
    if (debuggerPermissionState.value === 'checking') debuggerPermissionState.value = 'unknown';
    if (webRequestPermissionState.value === 'checking') webRequestPermissionState.value = 'unsupported';
    if (cookiePermissionState.value === 'checking') cookiePermissionState.value = 'unsupported';
  }
}


async function capturePageStorage() {
  const requestEpoch = pageDomEpoch;
  const pageUrl = pageContext.value?.url || '';
  const tabId = getCurrentSourceTabId();
  if (!pageControlEnabled.value || !pageDomEnabled.value || !pageUrl || tabId == null) return;

  pageStorageLoading.value = true;
  pageStorageError.value = '';
  pageStorageSnapshot.value = null;
  try {
    const expectedUrl = normalizePageUrl(pageUrl);
    const tab = await browser.tabs.get(tabId);
    if (!tab.url || normalizePageUrl(tab.url) !== expectedUrl) {
      throw new Error('来源标签页已导航，请先重新加载页面上下文。');
    }
    const results = await browser.scripting.executeScript({
      target: { tabId },
      func: () => {
        const limit = 100 * 1024;
        let used = 0;
        let truncated = false;
        const readStorage = (storage: Storage): Array<{ key: string; value: string }> => {
          const items: Array<{ key: string; value: string }> = [];
          for (let index = 0; index < storage.length; index++) {
            const key = storage.key(index);
            if (key === null) continue;
            const value = storage.getItem(key) ?? '';
            const bytes = new TextEncoder().encode(key + value).byteLength;
            if (used + bytes > limit) {
              truncated = true;
              break;
            }
            used += bytes;
            items.push({ key, value });
          }
          return items;
        };
        try {
          return {
            local: readStorage(window.localStorage),
            session: readStorage(window.sessionStorage),
            truncated,
          };
        } catch (error) {
          return {
            local: [],
            session: [],
            truncated: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
    const result = results[0]?.result as (PageStorageSnapshot & { error?: string }) | undefined;
    if (!result) throw new Error('浏览器没有返回页面存储数据。');
    if (result.error) throw new Error(result.error);
    if (requestEpoch !== pageDomEpoch || !pageControlEnabled.value || !pageDomEnabled.value) return;
    pageStorageSnapshot.value = {
      local: result.local,
      session: result.session,
      truncated: result.truncated,
    };
    revealedStorageKeys.value = new Set();
  } catch (error) {
    pageStorageError.value = error instanceof Error ? error.message : String(error);
  } finally {
    pageStorageLoading.value = false;
  }
}

function syncVisualViewport() {
  const height = window.visualViewport?.height || window.innerHeight;
  document.documentElement.style.setProperty('--chat-viewport-height', `${Math.round(height)}px`);
}

onMounted(async () => {
  networkInspectorEnabled = true;
  connectNetworkInspector();
  syncVisualViewport();
  window.visualViewport?.addEventListener('resize', syncVisualViewport);
  window.visualViewport?.addEventListener('scroll', syncVisualViewport);
  window.addEventListener('resize', syncVisualViewport);
  browser.storage.onChanged.addListener(onHighlightStorageChanged);
  browser.tabs.onActivated.addListener(onSidebarTabActivated);
  browser.tabs.onUpdated.addListener(onSourceTabUpdated);
  // 模型目录不可用不应阻塞正文加载和基础对话。
  void loadChatOptions().catch((error) => { chatOptionsError.value = error instanceof Error ? error.message : String(error); });
  void refreshPermissionStatus();
  await initChat();
});
onUnmounted(() => {
  networkInspectorEnabled = false;
  pageControlEpoch += 1;
  pageDomEpoch += 1;
  clearCookieSnapshot();
  clearPageSnapshots();
  stopAgentToolHeartbeat();
  try { networkPort?.disconnect(); } catch { /* already disconnected */ }
  networkPort = null;
  window.visualViewport?.removeEventListener('resize', syncVisualViewport);
  window.visualViewport?.removeEventListener('scroll', syncVisualViewport);
  window.removeEventListener('resize', syncVisualViewport);
  browser.storage.onChanged.removeListener(onHighlightStorageChanged);
  browser.tabs.onActivated.removeListener(onSidebarTabActivated);
  browser.tabs.onUpdated.removeListener(onSourceTabUpdated);
  if (sourceTabRefreshTimer) clearTimeout(sourceTabRefreshTimer);
  document.documentElement.style.removeProperty('--chat-viewport-height');
  disconnectPort();
});
</script>

<style scoped>
* {
  box-sizing: border-box;
  -webkit-tap-highlight-color: transparent;
}

.chat-root {
  display: flex;
  flex-direction: column;
  height: var(--chat-viewport-height, 100dvh);
  min-height: 0;
  overflow: hidden;
  /* 适配刘海屏 / 手势条 */
  padding: env(safe-area-inset-top) 0 0;
  background: #f7f8fa;
  color: #1a1a1a;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-size: 15px;
  line-height: 1.6;
}

.chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  background: #fff;
  border-bottom: 1px solid #ececec;
  flex-shrink: 0;
}

.src {
  min-width: 0;
}

.src-title {
  font-weight: 600;
  font-size: 15px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 60vw;
}

.src-url {
  font-size: 11px;
  color: #999;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.reload-btn {
  flex-shrink: 0;
  padding: 7px 12px;
  font-size: 13px;
  border: 1px solid #d9d9d9;
  border-radius: 8px;
  background: #fff;
  color: #1677ff;
  cursor: pointer;
  min-height: 36px;
}

.reload-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.close-btn {
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  min-height: 32px;
  padding: 0;
  font-size: 20px;
  line-height: 1;
  border: 1px solid #d9d9d9;
  border-radius: 50%;
  background: #fff;
  color: #666;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.close-btn:hover {
  background: #f5f5f5;
  color: #1a1a1a;
}
.close-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

/* 嵌入侧栏 iframe 时视口只有 ~380px，挤掉 URL 行避免头栏换行 */
@media (max-width: 480px) {
  .src-url {
    display: none;
  }
  .close-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .reload-btn { min-height: 40px; }
  .src-title {
    max-width: 50vw;
  }

  /* 移动端输入区保持输入框与发送按钮可见，不会溢出视口。 */
  .send-btn {
    min-width: 48px;
    min-height: 44px;
    padding: 0 10px;
    font-size: 14px;
  }
  .input {
    padding: 9px 10px;
    font-size: 15px;
  }
}


/* 次级 tab：设置与页面控制移出对话主区域 */
.side-tabs {
  flex: 0 0 auto;
  display: flex;
  gap: 2px;
  padding: 0 10px;
  background: #fff;
  border-bottom: 1px solid #ececec;
}
.side-tab {
  position: relative;
  padding: 9px 12px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: #8c8c8c;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.side-tab:hover { color: #595959; }
.side-tab.active {
  color: #1677ff;
  border-bottom-color: #1677ff;
  font-weight: 600;
}
.tab-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 5px;
  border-radius: 50%;
  background: #faad14;
  vertical-align: top;
}
.tab-pane {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
}
.settings-pane {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
  background: #f7f8fa;
}

/* === 本页高亮管理 === */
.highlights-pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  background: #f7f8fa;
}
.highlights-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.highlights-title {
  font-size: 13px;
  font-weight: 600;
  color: #262626;
}
.highlights-refresh {
  padding: 4px 10px;
  border: 1px solid #d9d9d9;
  border-radius: 4px;
  background: #fff;
  color: #595959;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.highlights-refresh:hover { border-color: #1677ff; color: #1677ff; }
.highlights-refresh:disabled { opacity: 0.6; cursor: default; }
.highlights-tip {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: #8c8c8c;
}
.highlights-empty {
  padding: 24px 12px;
  text-align: center;
  font-size: 12px;
  color: #8c8c8c;
  background: #fff;
  border-radius: 6px;
}
.highlight-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.highlight-item {
  display: flex;
  align-items: stretch;
  gap: 6px;
  padding: 8px;
  background: #fff;
  border: 1px solid #eee;
  border-radius: 6px;
}
.highlight-item.not-in-dom { opacity: 0.65; }
.highlight-jump {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 0;
  border: 0;
  background: transparent;
  text-align: left;
  font: inherit;
  cursor: pointer;
}
.highlight-jump:disabled { cursor: default; }
.highlight-index {
  flex: 0 0 auto;
  min-width: 18px;
  height: 18px;
  line-height: 18px;
  text-align: center;
  border-radius: 9px;
  background: #fff1d6;
  color: #ad6800;
  font-size: 11px;
}
.highlight-text {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  line-height: 1.6;
  color: #262626;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.highlight-remove {
  flex: 0 0 auto;
  align-self: center;
  padding: 4px 8px;
  border: 1px solid #ffccc7;
  border-radius: 4px;
  background: #fff;
  color: #ff4d4f;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.highlight-remove:hover { background: #fff2f0; }
.highlight-remove:disabled { opacity: 0.6; cursor: default; }
.settings-block,
.page-control-strip {
  background: #fff;
  border: 1px solid #ececec;
  border-radius: 10px;
  overflow: hidden;
}
.settings-heading {
  margin: 0;
  padding: 9px 12px;
  font-size: 13px;
  font-weight: 600;
  color: #262626;
  border-bottom: 1px solid #f0f0f0;
}
.settings-heading span {
  margin-left: 6px;
  color: #8c8c8c;
  font-size: 11px;
  font-weight: 400;
}
.chat-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 12px;
  padding: 10px 12px 12px;
  background: #fff;
}
.chat-controls label {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  min-width: 150px;
  color: #595959;
  font-size: 12px;
  flex: 1 1 170px;
}
.chat-controls .wide-field,
.chat-controls .chat-wide { flex-basis: 100%; }
.chat-controls select,
.chat-controls input {
  width: 100%;
  min-width: 0;
  max-width: none;
  height: 36px;
  padding: 6px 10px;
  border: 1px solid #d9d9d9;
  border-radius: 6px;
  background: #fff;
  color: #262626;
  font: inherit;
}
.chat-controls select:focus,
.chat-controls input:focus {
  border-color: #1677ff;
  outline: 2px solid rgb(22 119 255 / 12%);
}
.chat-controls select[multiple] { height: 76px; }
.advanced-settings {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid #f0f0f0;
  border-radius: 8px;
  background: #fafafa;
}
.advanced-settings > summary {
  cursor: pointer;
  color: #595959;
  font-size: 12px;
  font-weight: 600;
}
.advanced-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 12px;
  padding-top: 10px;
}
.chat-options-error {
  flex-basis: 100%;
  color: #cf1322;
  font-size: 12px;
  line-height: 1.5;
}
@media (max-width: 640px) {
  .chat-controls label { flex-basis: 100%; }
}

/* 页面控制卡片：自动运行，只有一个暂停开关 */
.page-control-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px 5px;
}
.page-control-copy {
  min-width: 0;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 6px;
}
.page-control-copy strong { font-size: 13px; }
.page-control-copy span {
  color: #8c8c8c;
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.page-control-toggle {
  flex-shrink: 0;
  padding: 4px 10px;
  border: 1px solid #d9d9d9;
  border-radius: 999px;
  background: #fff;
  color: #1677ff;
  font-size: 11px;
  cursor: pointer;
}
.page-control-status {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  padding: 0 12px 8px;
  color: #8c8c8c;
  font-size: 11px;
}
.page-tools { border-top: 1px solid #f0f0f0; }
.page-tools > summary {
  padding: 8px 12px;
  cursor: pointer;
  color: #595959;
  font-size: 12px;
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.page-tools > summary span { color: #999; font-weight: 400; }
.page-control-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.page-control-section-head > strong { font-size: 12px; }
.page-control-section-head > button,
.page-control-section > button {
  padding: 5px 9px;
  border: 1px solid #d9d9d9;
  border-radius: 6px;
  background: #fff;
  color: #262626;
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
}
.page-control-section-head > button:disabled,
.page-control-section > button:disabled { opacity: .5; cursor: default; }


.field-hint {
  margin: -2px 0 6px;
  font-size: 11px;
  line-height: 1.5;
  color: #8a8a8a;
}

.banner {
  padding: 8px 12px;
  font-size: 12px;
  background: #eef4ff;
  color: #1677ff;
  flex-shrink: 0;
}

.banner.config-warning {
  background: #fffbe6;
  color: #ad6800;
}
.banner-action {
  margin-left: 8px;
  padding: 1px 8px;
  border: 1px solid currentColor;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  font-size: 11px;
  cursor: pointer;
}
.settings-pane > .banner {
  border: 1px solid #ffe58f;
  border-radius: 8px;
}
.banner.config-error {
  background: #fff2f0;
  color: #cf1322;
}

.banner.ok {
  background: #f6ffed;
  color: #52c41a;
}

.banner.error {
  background: #fef0f0;
  color: #ff4d4f;
}

/* KV Cache 命中率提示条 */
.usage-hint {
  padding: 4px 12px;
  font-size: 11px;
  color: #8a8a8a;
  background: #fafafa;
  border-bottom: 1px solid #f0f0f0;
  flex-shrink: 0;
  text-align: right;
}

.banner-hint {
  margin-top: 4px;
  color: #c4564f;
  line-height: 1.4;
}

/* 手动输入上下文：自动读取失败时的兜底，保证"任何页面都能聊" */
.manual-context {
  padding: 10px 12px;
  background: #fffbe6;
  border-bottom: 1px solid #ffe58f;
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}
.manual-label {
  font-size: 12px;
  color: #ad6800;
  line-height: 1.5;
}
.manual-input {
  width: 100%;
  resize: vertical;
  min-height: 96px;
  max-height: 240px;
  padding: 8px 10px;
  font-size: 14px;
  line-height: 1.5;
  border: 1px solid #ffe58f;
  border-radius: 8px;
  outline: none;
  font-family: inherit;
  background: #fff;
  box-sizing: border-box;
}
.manual-input:focus {
  border-color: #1677ff;
}
.manual-btn {
  align-self: flex-end;
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 600;
  border: none;
  border-radius: 8px;
  background: #1677ff;
  color: #fff;
  cursor: pointer;
  min-height: 36px;
}
.manual-btn:disabled {
  background: #91caff;
  cursor: default;
}

.messages {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.empty {
  margin: auto;
  color: #999;
  font-size: 13px;
  text-align: center;
}

.empty ul {
  list-style: none;
  padding: 0;
  margin: 12px 0 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.empty li {
  background: #fff;
  border: 1px solid #ececec;
  border-radius: 8px;
  padding: 10px 12px;
  color: #1677ff;
  cursor: pointer;
  text-align: left;
}

.msg {
  display: flex;
}

.msg.user {
  justify-content: flex-end;
}

.msg.assistant {
  justify-content: flex-start;
}

.bubble {
  max-width: 85%;
  padding: 10px 12px;
  border-radius: 14px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.msg.user .bubble {
  background: #1677ff;
  color: #fff;
  border-bottom-right-radius: 4px;
}

.msg.assistant .bubble {
  background: #fff;
  color: #1a1a1a;
  border: 1px solid #ececec;
  border-bottom-left-radius: 4px;
}

.composer {
  display: flex;
  align-items: flex-end;
  /* 窄屏下允许输入框与发送按钮换行，避免发送按钮跑到视口外。 */
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 10px max(8px, env(safe-area-inset-bottom));
  background: #fff;
  border-top: 1px solid #ececec;
  flex-shrink: 0;
}

.input {
  flex: 1;
  /* min-width:0 是关键：flex 项默认 min-width:auto = min-content，而 textarea
     的 min-content 约为 cols 默认值（20 字符）。移动端窄屏下这个下限 + 两侧固定
     按钮会超过视口宽度，把发送按钮挤出屏幕。归零后输入框可收缩，按钮回到屏内。 */
  min-width: 0;
  resize: none;
  max-height: 120px;
  padding: 10px 12px;
  font-size: 15px;
  line-height: 1.5;
  border: 1px solid #d9d9d9;
  border-radius: 12px;
  outline: none;
  font-family: inherit;
}

.input:focus {
  border-color: #1677ff;
}

.input:disabled {
  background: #f5f5f5;
}

.send-btn {
  flex-shrink: 0;
  min-width: 56px;
  min-height: 42px;
  padding: 0 16px;
  border: none;
  border-radius: 12px;
  background: #1677ff;
  color: #fff;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
}

.send-btn:disabled {
  background: #91caff;
  cursor: default;
}
.page-control-content { padding: 0 12px 12px; }
.page-control-help { margin: 5px 0 8px; color: #8c8c8c; font-size: 11px; line-height: 1.5; }
.page-control-section { margin-top: 10px; padding-top: 9px; border-top: 1px solid #f0f0f0; }
.page-control-actions { display: flex; flex-wrap: wrap; gap: 7px; }
.page-control-actions button { padding: 5px 9px; border: 1px solid #d9d9d9; border-radius: 6px; background: #fff; color: #262626; font-size: 11px; }
.page-control-actions button:disabled { opacity: .5; }
.cookie-list { max-height: 180px; overflow: auto; border: 1px solid #eee; border-radius: 6px; }
.cookie-row { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr) auto; align-items: center; gap: 7px; padding: 7px; border-bottom: 1px solid #f3f3f3; }
.cookie-meta { min-width: 0; display: flex; flex-direction: column; overflow-wrap: anywhere; }
.cookie-meta strong { font-size: 11px; }
.cookie-meta span { color: #999; font-size: 10px; }
.cookie-row code { overflow-wrap: anywhere; color: #595959; font-size: 10px; }
.cookie-row button { padding: 4px 6px; border: 1px solid #d9d9d9; border-radius: 5px; background: #fff; font-size: 10px; }
.page-dom-preview { margin-top: 7px; }
.page-dom-preview > summary { cursor: pointer; font-size: 11px; color: #595959; }
.page-dom-preview pre { max-height: 220px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 10px; background: #fafafa; border: 1px solid #eee; padding: 8px; }
.storage-preview { margin-top: 7px; }
.storage-preview details { margin-top: 6px; border: 1px solid #eee; border-radius: 6px; }
.storage-preview summary { padding: 6px 8px; cursor: pointer; font-size: 11px; }
.storage-row { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr) auto; align-items: center; gap: 7px; padding: 6px 8px; border-top: 1px solid #f3f3f3; }
.storage-row strong { min-width: 0; overflow-wrap: anywhere; font-size: 10px; }
.storage-row code { min-width: 0; overflow-wrap: anywhere; color: #595959; font-size: 10px; }
.storage-row button { padding: 3px 6px; border: 1px solid #d9d9d9; border-radius: 5px; background: #fff; font-size: 10px; }
.network-list { max-height: 150px; overflow: auto; border: 1px solid #eee; }
.network-list button { width: 100%; display: grid; grid-template-columns: 48px 55px minmax(0,1fr); gap: 6px; padding: 6px; border: 0; border-bottom: 1px solid #f3f3f3; text-align: left; background: #fff; font-size: 11px; }
.network-list button.selected { background: #e6f4ff; }
.network-list button span:last-child { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.network-list p, .network-error { padding: 6px; font-size: 11px; }
.network-error { color: #cf1322; }
.page-control-section > pre { max-height: 180px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 10px; background: #fafafa; padding: 8px; }
.agent-tool-confirm, .agent-credential-artifact { margin: 8px 0; padding: 12px; border: 1px solid #91caff; border-radius: 10px; background: #f0f7ff; color: #1f1f1f; }
.agent-tool-confirm strong, .agent-credential-artifact strong { display: block; font-size: 13px; }
.agent-tool-name { margin-top: 6px; font-weight: 600; }
.agent-tool-confirm p, .agent-credential-artifact p { margin: 6px 0; font-size: 12px; line-height: 1.5; }
.agent-tool-target { overflow-wrap: anywhere; color: #444; }
.agent-tool-click-preview { margin: 8px 0; padding: 8px; border: 1px solid #d9d9d9; border-radius: 7px; background: #fff; overflow-wrap: anywhere; }
.agent-tool-click-preview strong { font-size: 12px; }
.agent-tool-click-preview p { margin: 4px 0; }

.agent-tool-warning { color: #ad6800; }
.agent-tool-actions { display: flex; gap: 8px; margin-top: 10px; }
.agent-tool-actions button, .agent-credential-artifact button { border: 1px solid #1677ff; border-radius: 6px; padding: 6px 12px; background: #1677ff; color: #fff; cursor: pointer; }
.agent-tool-actions button:last-child { background: #fff; color: #595959; border-color: #d9d9d9; }
.agent-tool-actions button:disabled { opacity: .55; cursor: default; }
.agent-tool-error { margin: 8px 0; padding: 8px 10px; border: 1px solid #ffccc7; border-radius: 8px; color: #cf1322; background: #fff2f0; font-size: 12px; }
.agent-credential-artifact details { margin: 8px 0; }
.agent-credential-artifact pre { max-height: 260px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 10px; background: #fff; border: 1px solid #e8e8e8; padding: 8px; }

</style>
