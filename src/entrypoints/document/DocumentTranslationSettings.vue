<template>
  <section class="panel translation-settings">
    <div class="settings-heading">
      <div>
        <h3>翻译设置</h3>
        <p class="muted small">这些配置只影响文学翻译，不会改变网页或选中文本的翻译 Provider。正在运行的任务沿用启动时配置；更改对下一次翻译或重试生效。</p>
      </div>
      <span v-if="saving" class="save-state">保存中…</span>
      <span v-else-if="saveMessage" class="save-state">{{ saveMessage }}</span>
    </div>

    <div v-if="!config.documentUseLocalAgent" class="setting-field">
      <label for="document-deepseek-key">DeepSeek API Key</label>
      <input id="document-deepseek-key" v-model="config.documentDeepseekApiKey" type="password"
        autocomplete="off" placeholder="输入 DeepSeek API Key" @change="saveConfig('documentDeepseekApiKey')" />
    </div>

    <div class="settings-grid">
      <label class="setting-field">
        <span>源语言</span>
        <select v-model="config.documentSourceLang" @change="saveConfig('documentSourceLang')">
          <option value="auto">自动检测（默认，由模型判断）</option>
          <option value="en">英语</option>
          <option value="zh">中文</option>
          <option value="ja">日语</option>
          <option value="ko">韩语</option>
          <option value="fr">法语</option>
          <option value="de">德语</option>
        </select>
      </label>
      <label class="setting-field">
        <span>目标语言</span>
        <select v-model="config.documentTargetLang" @change="saveConfig('documentTargetLang')">
          <option value="zh">中文</option>
          <option value="en">英语</option>
          <option value="ja">日语</option>
          <option value="ko">韩语</option>
          <option value="fr">法语</option>
          <option value="de">德语</option>
        </select>
      </label>
    </div>

    <label class="setting-field">
      <span>翻译类型</span>
      <select v-model="config.documentTranslationMode" @change="saveConfig('documentTranslationMode')">
        <option value="technical">科技/信息翻译</option>
        <option value="literary">文学翻译</option>
      </select>
      <small class="muted">
        科技模式重准确、清晰和术语控制；文学模式重叙述声音、人物口吻、节奏与自然表达，不使用通用术语表。
      </small>
    </label>

    <label class="setting-field">
      <span>翻译文风</span>
      <select v-model="config.documentPromptStyle" @change="saveConfig('documentPromptStyle')">
        <option value="default">通用自然翻译</option>
        <option value="jinyong">金庸武侠</option>
        <option value="acheng">阿城白描</option>
        <option value="wangxiaobo">王小波大白话</option>
      </select>
    </label>

    <label class="switch-line">
      <input v-model="config.documentUseLocalAgent" type="checkbox" @change="onLocalAgentToggle" />
      <span>使用本机 Workbuddy / OpenCode 翻译</span>
    </label>
    <small class="muted">文学翻译会独立检测本机服务；服务可用时默认启用。手动关闭后会记住选择，不影响网页翻译配置。</small>

    <div v-if="config.documentUseLocalAgent" class="settings-subpanel">
      <label class="setting-field">
        <span>本机 Agent</span>
        <select v-model="config.documentLocalAgentProvider" @change="saveConfig('documentLocalAgentProvider')">
          <option value="workbuddy">Workbuddy / CodeBuddy SDK</option>
          <option value="opencode">OpenCode CLI</option>
        </select>
      </label>
      <label class="setting-field">
        <span>本机服务地址</span>
        <input v-model="config.documentLocalAgentUrl" type="url" placeholder="http://127.0.0.1:8789"
          @change="saveLocalAgentUrl" />
      </label>
      <label class="setting-field">
        <span>模型覆盖（可选）</span>
        <input v-model="config.documentLocalAgentModel" placeholder="auto；或 provider/model"
          @change="onDocumentLocalAgentModelChange" />
        <small class="muted">auto 优先使用本机服务环境变量；OpenCode 示例：openai/gpt-5.4。</small>
      </label>
      <label class="setting-field">
        <span>本机服务 Token（可选）</span>
        <input v-model="config.documentLocalAgentToken" type="password" autocomplete="off"
          placeholder="服务端未配置 Token 时留空" @change="saveConfig('documentLocalAgentToken')" />
      </label>
      <div class="connection-row">
        <button type="button" class="btn" :disabled="checking" @click="checkLocalService">
          {{ checking ? '正在检查…' : '测试本机服务连接' }}
        </button>
        <span v-if="localStatus === 'ok'" class="connection-ok">本机服务可连接</span>
        <span v-else-if="localStatus === 'fail'" class="connection-fail">本机服务不可用，请检查地址和服务进程</span>
      </div>

      <details class="strategy-settings task-profile-settings">
        <summary>按任务配置推理强度、缓存档位、备用模型与 Prompt</summary>
        <p class="muted small">
          六个文学任务都可分别配置思考方式、推理强度与 Provider prompt cache 档位；初译默认启用思考、推理强度为 low，可按需改为自适应或不思考。
          缓存档位只影响 TTL，不会改变提示词或工具定义；前缀不稳定时，无论 long/short 都不会计费命中。
          这些设置直接对应 CodeBuddy SDK 的 query() 参数。
          对声明了多档 context window 的模型，额外显示本任务的上下文窗口档位；留空仍使用模型 defaultLength，不改变默认设置。
          为确保参数生效，这些任务使用单次 query，而非复用 V2 Session；批量任务会有额外 CLI 启动开销，推理强度越高也会越慢。
        </p>
        <article v-for="task in codeBuddyTaskOptions" :key="task.key" class="task-profile-card">
          <div class="task-profile-heading">
            <div>
              <strong>{{ task.label }}</strong>
              <p class="muted small">{{ task.description }}</p>
            </div>
          </div>
          <template v-if="config.documentLocalAgentProvider === 'workbuddy'">
            <div class="settings-grid">
              <label class="setting-field">
                <span>本任务模型覆盖（可选）</span>
                <select v-model="config.documentCodeBuddyTaskProfiles[task.key].model"
                  @change="onTaskModelChange(task.key)">
                  <option value="">留空继承上面的模型覆盖</option>
                  <option v-for="model in codeBuddyModels" :key="model.id" :value="model.id">
                    {{ model.id }}{{ model.credits != null ? '（' + model.credits + ' credits）' : '' }}
                  </option>
                </select>
                <small class="muted">选择 CodeBuddy SDK 可识别的模型；列表来自本机服务 /api/codebuddy/models。</small>
              </label>
              <label v-if="hasMultipleContextWindowOptions(task.key)" class="setting-field">
                <span>上下文窗口档位（可选）</span>
                <select :value="String(config.documentCodeBuddyTaskProfiles[task.key].contextWindow ?? '')"
                  @change="onContextWindowChange(task.key, $event)">
                  <option value="">默认（模型 defaultLength）</option>
                  <option v-for="option in codeBuddyContextWindowOptions[task.key]?.options || []"
                    :key="option.value" :value="option.value">
                    {{ option.name }}
                  </option>
                </select>
                <small class="muted">
                  留空使用模型默认档位；仅当模型声明多档窗口且每档不超过 maxInputTokens 时显示。
                  此设置不更改模型物理上限，也不等同于 autoCompactWindow。
                </small>
              </label>
              <label class="setting-field">
                <span>备用模型（可选）</span>
                <select v-model="config.documentCodeBuddyTaskProfiles[task.key].fallbackModel"
                  @change="saveConfig('documentCodeBuddyTaskProfiles')">
                  <option value="">留空（不启用备用）</option>
                  <option v-for="model in fallbackModelOptions(task.key)" :key="model.id" :value="model.id">
                    {{ model.id }}{{ model.credits != null ? '（' + model.credits + ' credits）' : '' }}
                  </option>
                </select>
                <small class="muted">主模型不可用时尝试；列表来自本机服务 /api/codebuddy/models。</small>
              </label>
              <label class="setting-field">
                <span>思考方式</span>
                <select :value="config.documentCodeBuddyTaskProfiles[task.key].thinkingMode"
                  @change="onThinkingModeChange(task.key, $event)">
                  <option value="disabled">不思考（最快）</option>
                  <option value="adaptive">自适应（由运行时决定）</option>
                  <option value="enabled">思考（更慢，更稳）</option>
                </select>
                <small class="muted">每个文学任务都可单独选择；推理强度在下方独立配置。</small>
              </label>
              <label class="setting-field">
                <span>推理强度</span>
                <select v-model="config.documentCodeBuddyTaskProfiles[task.key].effort"
                  @change="saveConfig('documentCodeBuddyTaskProfiles')">
                  <option value="low">低 · 较快</option>
                  <option value="medium">中 · 均衡</option>
                  <option value="high">高 · 深入</option>
                  <option value="xhigh">Extra High · 最深入</option>
                </select>
              </label>
              <label class="setting-field">
                <span>Prompt Cache 档位</span>
                <select :value="config.documentCodeBuddyTaskProfiles[task.key].promptCacheRetention || 'long'"
                  @change="onPromptCacheRetentionChange(task.key, $event)">
                  <option value="long">long · 默认（1 小时）</option>
                  <option value="short">short · 短 TTL（排障用）</option>
                </select>
                <small class="muted">Hy4 flash 缓存命中按 0.02 元/百万 Token 计价；未命中按 0.5 元/百万 Token。档位只是 TTL，前缀不匹配时不会命中。</small>
              </label>
            </div>
          </template>
          <label class="setting-field task-prompt-field">
            <span>本任务附加 System Prompt</span>
            <textarea v-model="config.documentCodeBuddyTaskProfiles[task.key].systemPromptAppendix"
              rows="3" spellcheck="false"
              placeholder="可选：补充本任务特有的指令；系统内置的证据、JSON 和安全约束仍会保留。"
              @change="saveConfig('documentCodeBuddyTaskProfiles')" />
            <small class="muted">附加指令放在内置任务契约之前，不会替换服务端必须保留的约束。</small>
          </label>
          <label v-if="task.key !== 'translation'" class="setting-field task-prompt-field">
            <span>本任务 User Prompt 模板（可选）</span>
            <textarea v-model="config.documentCodeBuddyTaskProfiles[task.key].userPromptTemplate"
              rows="3" spellcheck="false"
              placeholder="可用 {{CONTENT}} 插入系统构造的完整任务输入；留空使用内置模板。"
              @change="saveConfig('documentCodeBuddyTaskProfiles')" />
            <small class="muted">未填写占位符时，服务端会把完整内置任务输入追加到模板后，避免漏掉原文或 JSON 数据。</small>
          </label>
          <p v-if="task.key === 'translation'" class="muted small">
            完整初译 System/User Prompt 仍在文学页的“文学翻译 Prompt”编辑器中；此处配置翻译专属推理选项和附加指令。
          </p>
          <details v-else class="built-in-prompt-preview">
            <summary>查看服务端实际使用的内置 System Prompt（只读）</summary>
            <pre v-if="builtInTaskPrompts[task.key]">{{ builtInTaskPrompts[task.key] }}</pre>
            <p v-else-if="promptPreviewLoading" class="muted small">正在读取内置提示词…</p>
            <p v-else-if="promptPreviewError" class="muted small">{{ promptPreviewError }}</p>
            <p v-else class="muted small">请先启动并连接本机 Agent 服务，再读取内置提示词。</p>
          </details>
          <details v-if="task.key !== 'translation'" class="built-in-prompt-preview">
            <summary>查看服务端内置 User Prompt / 输入结构（只读示例）</summary>
            <pre v-if="builtInTaskUserPrompts[task.key]">{{ builtInTaskUserPrompts[task.key] }}</pre>
            <p v-else-if="promptPreviewLoading" class="muted small">正在读取内置提示词…</p>
            <p v-else-if="promptPreviewError" class="muted small">{{ promptPreviewError }}</p>
            <p v-else class="muted small">请先启动并连接本机 Agent 服务，再读取内置提示词。</p>
          </details>
        </article>
      </details>

      <details class="strategy-settings">
        <summary>高级运行策略</summary>
        <p class="muted small">
          仅影响通过本机 Local Agent 新建的文学翻译运行。修改后保存到文学配置，并在下一次运行生效。
          服务端仍会校验并发预算；文学模式保留章节分批、人物记忆、证据边界和防剧透约束。
        </p>
        <label class="setting-field">
          <span>文学审校强度</span>
          <select v-model="config.documentReviewStrength" @change="onReviewStrengthChange">
            <option v-for="option in reviewStrengthOptions" :key="option.value" :value="option.value">
              {{ option.label }}
            </option>
          </select>
          <small class="muted">{{ reviewStrengthHint }}</small>
        </label>
        <div class="settings-grid">
          <label class="setting-field">
            <span>每批最多片段数</span>
            <select v-model.number="config.documentBatchMaxSegments" @change="saveConfig('documentBatchMaxSegments')">
              <option :value="8">8 段</option>
              <option :value="12">12 段</option>
              <option :value="16">16 段（默认）</option>
              <option :value="20">20 段</option>
              <option :value="24">24 段</option>
            </select>
          </label>
          <label class="setting-field">
            <span>每批原文字符上限</span>
            <select v-model.number="config.documentBatchMaxSourceChars" @change="saveConfig('documentBatchMaxSourceChars')">
              <option :value="4000">4,000 字符</option>
              <option :value="6000">6,000 字符</option>
              <option :value="8000">8,000 字符（默认）</option>
              <option :value="10000">10,000 字符</option>
              <option :value="12000">12,000 字符</option>
            </select>
          </label>
          <label class="setting-field">
            <span>初译并发上限</span>
            <select v-model.number="config.documentTranslationConcurrency" @change="saveConfig('documentTranslationConcurrency')">
              <option :value="1">1 路</option>
              <option :value="2">2 路</option>
              <option :value="3">3 路</option>
              <option :value="4">4 路（默认）</option>
              <option :value="5">5 路</option>
              <option :value="6">6 路</option>
            </select>
            <small class="muted">初译与审校共享默认 6 个会话槽；实际并发会按总槽位预算自动收敛，不会超出池容量。</small>
          </label>
          <label class="setting-field">
            <span>审校基础并发</span>
            <select v-model.number="config.documentReviewConcurrency" @change="saveConfig('documentReviewConcurrency')">
              <option :value="1">1 路</option>
              <option :value="2">2 路（默认）</option>
              <option :value="3">3 路</option>
              <option :value="4">4 路</option>
            </select>
            <small class="muted">审校基础并发越高，初译可用并发越少；初译未占用的会话槽会自动分配给审校。初译结束后，审校可使用会话池剩余容量。默认池为 6 槽，实际以服务端配置为准。</small>
          </label>
          <label class="setting-field">
            <span>前文参考片段数</span>
            <select v-model.number="config.documentPrecedingContextSegments" @change="saveConfig('documentPrecedingContextSegments')">
              <option :value="0">不注入前文</option>
              <option :value="2">2 段</option>
              <option :value="4">4 段（默认）</option>
              <option :value="6">6 段</option>
            </select>
            <small class="muted">只用于指代和场景消歧，不进入本批翻译结果；不能读取后续章节。</small>
          </label>
          <label class="setting-field">
            <span>TranslationBrief 上下文预算</span>
            <select v-model.number="config.documentContextBudgetChars" @change="saveConfig('documentContextBudgetChars')">
              <option :value="8000">8,000 字符</option>
              <option :value="12000">12,000 字符</option>
              <option :value="16000">16,000 字符</option>
              <option :value="18000">18,000 字符（默认）</option>
            </select>
            <small class="muted">预算不足时优先裁剪低优先级记忆；服务端硬上限为 18,000 字符。</small>
          </label>
          <label class="setting-field">
            <span>单批模型调用最大尝试次数</span>
            <select v-model.number="config.documentMaxModelAttempts" @change="saveConfig('documentMaxModelAttempts')">
              <option :value="1">1 次（不重试）</option>
              <option :value="2">2 次（默认，允许重试一次）</option>
            </select>
            <small class="muted">重试时只提交未返回的片段，不重发已成功的整批内容。</small>
          </label>
        </div>
      </details>
    </div>

    <label class="switch-line">
      <input v-model="config.documentUseServerTranslation" type="checkbox" :disabled="config.documentUseLocalAgent"
        @change="saveConfig('documentUseServerTranslation')" />
      <span>通过远程服务翻译</span>
    </label>
    <p v-if="config.documentUseLocalAgent" class="muted small">文学翻译使用本机 Agent；网页和选中文本翻译仍使用它们自己的配置。</p>

    <details v-if="config.documentUseServerTranslation" class="settings-subpanel server-settings" open>
      <summary>服务端翻译设置</summary>
      <label class="setting-field">
        <span>服务端翻译地址</span>
        <input v-model="config.documentServerUrl" type="url" placeholder="https://s.sunxiunan.com/fanyi/page"
          @change="saveConfig('documentServerUrl')" />
      </label>
      <label class="setting-field">
        <span>服务端翻译 Provider</span>
        <select v-model="config.documentProvider" @change="saveConfig('documentProvider')">
          <option value="deepseek">DeepSeek</option>
          <option value="openrouter">OpenRouter</option>
          <option value="nvidia">NVIDIA</option>
          <option value="cloudflare">Cloudflare</option>
          <option value="gemini">Gemini</option>
          <option value="opencode">OpenCode</option>
        </select>
      </label>
    </details>

    <div class="connection-footer">
      <button type="button" class="link-button" :disabled="checking" @click="checkConfiguration">
        {{ checking ? '检查中…' : '检查当前翻译配置' }}
      </button>
      <span v-if="configStatus === 'ok'" class="connection-ok">配置检查通过</span>
      <span v-else-if="configStatus === 'fail'" class="connection-fail">{{ configStatusDetail || '配置检查失败' }}</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import {
  DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES,
  DOCUMENT_REVIEW_STRENGTH_OPTIONS,
  getConfig,
  setConfig,
  type Config,
  type DocumentCodeBuddyTaskKey,
} from '@/entrypoints/utils/config';
import { isLocalAgentServiceAvailable } from '@/entrypoints/utils/localAgentHealth';
import { normalizeContextWindowOption, type CodeBuddyContextWindowOption } from '@/entrypoints/utils/codeBuddyContextWindow';

const props = defineProps<{
  activeSourceLang?: string;
  activeTargetLang?: string;
  activePromptStyle?: string;
}>();
const emit = defineEmits<{
  updated: [config: Config, changedFields: (keyof Config)[]];
}>();

/**
 * 设置页读的是"当前服务能力"（内置 Prompt、模型列表、上下文窗口）。
 * 端口假活时 fetch 会一直悬着，按钮就永远停在"读取中…"，用户既看不到结果也看不到失败。
 * 这些读取都是可重试的展示数据，超时按失败处理比无限等待更有用。
 */
const SETTINGS_REQUEST_TIMEOUT_MS = 8_000;
const reviewStrengthOptions = DOCUMENT_REVIEW_STRENGTH_OPTIONS;
const reviewStrengthHint = computed(() =>
  reviewStrengthOptions.find((option) => option.value === config.value.documentReviewStrength)?.hint || '',
);

const config = ref<Config>({
  sourceLang: 'auto',
  targetLang: 'zh',
  deepseekApiKey: '',
  provider: 'deepseek',
  promptStyle: 'default',
  translationMode: 'technical',
  webEnhancedQuality: false,
  mobileFloatingButtonEnabled: true,
  shortcuts: {
    translatePage: 'Alt+T',
    translateSelection: 'Alt+S',
    restoreOriginal: 'Alt+R',
    toggleTranslation: 'Alt+V',
  },
  useServerTranslation: false,
  serverUrl: 'https://s.sunxiunan.com/fanyi/page',
  useLocalAgent: false,
  localAgentProvider: 'workbuddy',
  localAgentUrl: 'http://127.0.0.1:8789',
  localAgentModel: 'auto',
  localAgentToken: '',
  chatBackend: 'remote',
  chatProvider: 'deepseek',
  chatApiBaseUrl: 'https://api.deepseek.com/v1',
  chatApiKey: '',
  chatModel: '',
  chatThinkingMode: 'adaptive',
  chatEffort: 'medium',
  chatSkillIds: [],
  remoteServiceToken: '',
  documentSourceLang: 'auto',
  documentTargetLang: 'zh',
  documentDeepseekApiKey: '',
  documentProvider: 'deepseek',
  documentPromptStyle: 'default',
  documentTranslationMode: 'literary',
  documentUseServerTranslation: false,
  documentServerUrl: 'https://s.sunxiunan.com/fanyi/page',
  documentUseLocalAgent: false,
  documentAutoSelectLocalAgent: true,
  documentLocalAgentProvider: 'workbuddy',
  documentLocalAgentUrl: 'http://127.0.0.1:8789',
  documentLocalAgentModel: 'auto',
  documentLocalAgentToken: '',
  documentCodeBuddyTaskProfiles: DEFAULT_DOCUMENT_CODEBUDDY_TASK_PROFILES,
  documentBatchMaxSegments: 16,
  documentBatchMaxSourceChars: 8000,
  documentTranslationConcurrency: 4,
  documentReviewConcurrency: 2,
  documentReviewStrength: 'medium',
  documentPrecedingContextSegments: 4,
  documentContextBudgetChars: 18000,
  documentMaxModelAttempts: 2,
  documentLiteraryReviewEnabled: true,
  documentEnglishFontFamily: 'Georgia',
  documentChineseFontFamily: 'Noto Serif CJK SC',
  documentEnglishFontSize: 17,
  documentChineseFontSize: 18,
  documentSystemPromptOverride: '',
  documentUserPromptTemplate: '',
});
const codeBuddyTaskOptions: Array<{ key: DocumentCodeBuddyTaskKey; label: string; description: string }> = [
  { key: 'translation', label: '文学初译', description: '默认启用低强度思考，可按需改为自适应或不思考；重点处理语义歧义、人物语气和文学表达。' },
  { key: 'accuracyReview', label: '准确性 / 术语审校', description: '核对意义、事实、漏译、增译、否定、指代和专名一致性。' },
  { key: 'styleReview', label: '人物声音 / 文风审校', description: '检查人物语言差异、说话人归属、叙述声音、语域与文学节奏。' },
  { key: 'chineseEditorial', label: '中文文学编辑', description: '只看中文译稿，处理语序、搭配、虚词、翻译腔和句子节奏；不判断原文准确性。' },
  { key: 'literaryAnalysis', label: '章节文学分析', description: '分析当前章节的人物画像、关系语言、锚点与书籍记忆。' },
  { key: 'contextGraph', label: '全书预处理 / Context Graph', description: '跨章节抽样，建立人物、实体、关系和叙述风格图谱。' },
];
const initialized = ref(false);
const saving = ref(false);
const saveMessage = ref('');
const checking = ref(false);
const localStatus = ref<'unknown' | 'ok' | 'fail'>('unknown');
const configStatus = ref<'unknown' | 'ok' | 'fail'>('unknown');
const configStatusDetail = ref('');
const builtInTaskPrompts = ref<Partial<Record<DocumentCodeBuddyTaskKey, string>>>({});
const builtInTaskUserPrompts = ref<Partial<Record<DocumentCodeBuddyTaskKey, string>>>({});
const codeBuddyModels = ref<Array<{ id: string; credits?: number | null }>>([]);
const codeBuddyContextWindowOptions = ref<Partial<Record<DocumentCodeBuddyTaskKey, CodeBuddyContextWindowOption>>>({});
function hasMultipleContextWindowOptions(taskKey: DocumentCodeBuddyTaskKey): boolean {
  return (codeBuddyContextWindowOptions.value[taskKey]?.options?.length ?? 0) >= 2;
}
const codeBuddyContextOptionsRequestVersion = ref(0);
const promptPreviewLoading = ref(false);
const promptPreviewError = ref('');

onMounted(async () => {
  config.value = await getConfig();
  // Compatibility with installs that only had the previous boolean review switch.
  if (config.value.documentLiteraryReviewEnabled === false) {
    config.value.documentReviewStrength = 'off';
  }
  applyActiveDocumentLanguages();
  initialized.value = true;
  // Probe independently of the webpage profile. The saved auto-select preference
  // distinguishes first-run defaults from an explicit user opt-out.
  void checkLocalService();
});

watch(
  () => [props.activeSourceLang, props.activeTargetLang, props.activePromptStyle],
  () => {
    if (initialized.value) applyActiveDocumentLanguages();
  },
);

watch(
  () => [
    config.value.documentLocalAgentModel,
    config.value.documentLocalAgentProvider,
    ...codeBuddyTaskOptions.map((task) => config.value.documentCodeBuddyTaskProfiles[task.key].model),
  ],
  () => {
    if (initialized.value && localStatus.value === 'ok') void loadCodeBuddyContextWindowOptions();
  },
);

function applyActiveDocumentLanguages() {
  // 文学会话可以单独保存语言选择；打开第二个 Tab 时应显示当前作品实际使用的语言，
  // 而不是用网页翻译的全局设置覆盖当前文学会话。手动修改后会保存到文学专用配置。
  if (props.activeSourceLang) config.value.documentSourceLang = props.activeSourceLang;
  if (props.activeTargetLang) config.value.documentTargetLang = props.activeTargetLang;
  // 文风同样跟着文学项目走：打开某本书时要显示它自己的文风，而不是别的书最后选的那个。
  if (props.activePromptStyle) {
    config.value.documentPromptStyle = props.activePromptStyle as Config['documentPromptStyle'];
  }
}

const documentConfigFields: (keyof Config)[] = [
  'documentSourceLang', 'documentTargetLang', 'documentDeepseekApiKey', 'documentProvider',
  'documentPromptStyle', 'documentTranslationMode', 'documentUseServerTranslation', 'documentServerUrl',
  'documentUseLocalAgent', 'documentAutoSelectLocalAgent', 'documentLocalAgentProvider', 'documentLocalAgentUrl',
  'documentLocalAgentModel', 'documentLocalAgentToken', 'documentCodeBuddyTaskProfiles',
  'documentBatchMaxSegments', 'documentBatchMaxSourceChars', 'documentTranslationConcurrency',
  'documentReviewConcurrency', 'documentReviewStrength', 'documentPrecedingContextSegments', 'documentContextBudgetChars',
  'documentMaxModelAttempts', 'documentLiteraryReviewEnabled',
];

async function onReviewStrengthChange() {
  config.value.documentLiteraryReviewEnabled = config.value.documentReviewStrength !== 'off';
  await saveConfig('documentReviewStrength', 'documentLiteraryReviewEnabled');
}

async function saveConfig(...fields: (keyof Config)[]) {
  if (!initialized.value || fields.length === 0) return;
  // First document-setting edit snapshots inherited values into a complete document-only profile.
  const patch = Object.fromEntries(documentConfigFields.map((field) => [field, config.value[field]])) as Partial<Config>;
  saving.value = true;
  saveMessage.value = '';
  try {
    await setConfig(patch);
    emit('updated', JSON.parse(JSON.stringify(config.value)) as Config, fields);
    saveMessage.value = '文学配置已保存';
  } finally {
    saving.value = false;
  }
}

/**
 * 备用模型下拉选项。
 * 模型列表来自本机服务；若用户已保存一个不在列表里的值（如旧默认值 hy3），
 * 必须把它保留为选项，否则 <select> 会静默复位成空值。
 */
function fallbackModelOptions(task: DocumentCodeBuddyTaskKey): Array<{ id: string; credits?: number | null }> {
  const current = config.value.documentCodeBuddyTaskProfiles[task].fallbackModel?.trim();
  const options = codeBuddyModels.value.map((model) => ({ id: model.id, credits: model.credits }));
  if (current && !options.some((option) => option.id === current)) {
    options.unshift({ id: current, credits: null });
  }
  return options;
}

async function onTaskModelChange(task: DocumentCodeBuddyTaskKey) {
  // Context-window tiers belong to a model; clear a value that may not exist on the new model.
  delete config.value.documentCodeBuddyTaskProfiles[task].contextWindow;
  await saveConfig('documentCodeBuddyTaskProfiles');
  if (localStatus.value === 'ok') void loadCodeBuddyContextWindowOptions();
}

async function onDocumentLocalAgentModelChange() {
  let changedProfiles = false;
  for (const task of codeBuddyTaskOptions) {
    const profile = config.value.documentCodeBuddyTaskProfiles[task.key];
    if (!profile.model && profile.contextWindow !== undefined) {
      delete profile.contextWindow;
      changedProfiles = true;
    }
  }
  if (changedProfiles) {
    await saveConfig('documentLocalAgentModel', 'documentCodeBuddyTaskProfiles');
  } else {
    await saveConfig('documentLocalAgentModel');
  }
  if (localStatus.value === 'ok') void loadCodeBuddyContextWindowOptions();
}

async function onContextWindowChange(task: DocumentCodeBuddyTaskKey, event: Event) {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) return;
  const profile = config.value.documentCodeBuddyTaskProfiles[task];
  const raw = target.value;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (raw === '') delete profile.contextWindow;
  else if (Number.isSafeInteger(value) && value > 0) profile.contextWindow = value;
  else return;
  await saveConfig('documentCodeBuddyTaskProfiles');
}
async function onThinkingModeChange(task: DocumentCodeBuddyTaskKey, event: Event) {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) return;
  const profile = config.value.documentCodeBuddyTaskProfiles[task];
  if (target.value === 'disabled' || target.value === 'adaptive' || target.value === 'enabled') {
    profile.thinkingMode = target.value;
  }
  await saveConfig('documentCodeBuddyTaskProfiles');
}
async function onPromptCacheRetentionChange(task: DocumentCodeBuddyTaskKey, event: Event) {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) return;
  const profile = config.value.documentCodeBuddyTaskProfiles[task];
  profile.promptCacheRetention = target.value === 'short' ? 'short' : 'long';
  await saveConfig('documentCodeBuddyTaskProfiles');
}

async function onLocalAgentToggle() {
  config.value.documentAutoSelectLocalAgent = config.value.documentUseLocalAgent;
  if (config.value.documentUseLocalAgent) {
    config.value.documentUseServerTranslation = false;
    localStatus.value = 'unknown';
  } else {
    // A manual opt-out must survive future settings-panel mounts.
    config.value.documentAutoSelectLocalAgent = false;
    localStatus.value = 'unknown';
  }
  await saveConfig('documentUseLocalAgent', 'documentAutoSelectLocalAgent', 'documentUseServerTranslation');
  if (config.value.documentUseLocalAgent) void checkLocalService();
}

async function saveLocalAgentUrl() {
  await saveConfig('documentLocalAgentUrl');
  if (config.value.documentUseLocalAgent) void checkLocalService();
}

async function checkLocalService() {
  checking.value = true;
  localStatus.value = 'unknown';
  try {
    const available = await isLocalAgentServiceAvailable(
      config.value.documentLocalAgentUrl || 'http://127.0.0.1:8789',
    );
    localStatus.value = available ? 'ok' : 'fail';
    if (available) {
      await loadBuiltInTaskPrompts();
      await loadCodeBuddyModels();
    } else {
      codeBuddyModels.value = [];
      codeBuddyContextWindowOptions.value = {};
    }
    if (available && config.value.documentAutoSelectLocalAgent && !config.value.documentUseLocalAgent) {
      config.value.documentUseLocalAgent = true;
      config.value.documentUseServerTranslation = false;
      await saveConfig('documentUseLocalAgent', 'documentUseServerTranslation');
    }
  } catch {
    localStatus.value = 'fail';
  } finally {
    checking.value = false;
  }
}

async function loadBuiltInTaskPrompts() {
  promptPreviewLoading.value = true;
  promptPreviewError.value = '';
  builtInTaskPrompts.value = {};
  builtInTaskUserPrompts.value = {};
  try {
    const url = new URL(config.value.documentLocalAgentUrl || 'http://127.0.0.1:8789');
    url.pathname = '/api/config/task-prompts';
    url.search = '';
    url.hash = '';
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        ...(config.value.documentLocalAgentToken
          ? { Authorization: 'Bearer ' + config.value.documentLocalAgentToken }
          : {}),
      },
      signal: AbortSignal.timeout(SETTINGS_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('读取内置 Prompt 失败（HTTP ' + response.status + '）');
    const data = await response.json() as {
      prompts?: Partial<Record<DocumentCodeBuddyTaskKey, string>>;
      userPromptTemplates?: Partial<Record<DocumentCodeBuddyTaskKey, string>>;
    };
    builtInTaskPrompts.value = data.prompts && typeof data.prompts === 'object' ? data.prompts : {};
    builtInTaskUserPrompts.value = data.userPromptTemplates && typeof data.userPromptTemplates === 'object'
      ? data.userPromptTemplates : {};
  } catch (error) {
    promptPreviewError.value = error instanceof Error ? error.message : String(error);
  } finally {
    promptPreviewLoading.value = false;
  }
}

async function loadCodeBuddyModels() {
  try {
    const url = new URL(config.value.documentLocalAgentUrl || 'http://127.0.0.1:8789');
    url.pathname = '/api/codebuddy/models';
    url.search = '';
    url.hash = '';
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        ...(config.value.documentLocalAgentToken
          ? { Authorization: 'Bearer ' + config.value.documentLocalAgentToken }
          : {}),
      },
      signal: AbortSignal.timeout(SETTINGS_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('读取 CodeBuddy 模型列表失败（HTTP ' + response.status + '）');
    const data = await response.json() as { data?: Array<{ id: string; credits?: number | null }> };
    codeBuddyModels.value = Array.isArray(data.data) ? data.data.map((item) => ({ id: item.id, credits: item.credits ?? null })) : [];
  } catch {
    codeBuddyModels.value = [];
  }
  if (localStatus.value === 'ok') await loadCodeBuddyContextWindowOptions();
}

async function loadCodeBuddyContextWindowOptions() {
  const requestVersion = ++codeBuddyContextOptionsRequestVersion.value;
  if (config.value.documentLocalAgentProvider !== 'workbuddy') {
    codeBuddyContextWindowOptions.value = {};
    return;
  }
  const next: Partial<Record<DocumentCodeBuddyTaskKey, CodeBuddyContextWindowOption>> = {};
  let couldValidateStoredSelections = false;
  const invalidStoredValues: DocumentCodeBuddyTaskKey[] = [];
  await Promise.all(codeBuddyTaskOptions.map(async (task) => {
    const profile = config.value.documentCodeBuddyTaskProfiles[task.key];
    const model = profile.model.trim() || config.value.documentLocalAgentModel.trim() || 'auto';
    try {
      const url = new URL(config.value.documentLocalAgentUrl || 'http://127.0.0.1:8789');
      url.pathname = '/api/codebuddy/config-options';
      url.search = '';
      url.hash = '';
      url.searchParams.set('model', model);
      if (profile.contextWindow !== undefined) url.searchParams.set('currentValue', String(profile.contextWindow));
      const response = await fetch(url.toString(), {
        method: 'GET',
        cache: 'no-store',
        headers: {
          ...(config.value.documentLocalAgentToken
            ? { Authorization: 'Bearer ' + config.value.documentLocalAgentToken }
            : {}),
        },
        signal: AbortSignal.timeout(SETTINGS_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return;
      couldValidateStoredSelections = true;
      const payload = await response.json() as { configOptions?: unknown };
      const rawOption = Array.isArray(payload.configOptions) ? payload.configOptions[0] : undefined;
      const option = normalizeContextWindowOption(rawOption);
      if (option) {
        next[task.key] = option;
        if (profile.contextWindow !== undefined && !option.options.some((entry) => entry.value === String(profile.contextWindow))) {
          invalidStoredValues.push(task.key);
        }
      } else if (profile.contextWindow !== undefined) {
        // Successful response with no selector means this model no longer exposes multiple tiers.
        invalidStoredValues.push(task.key);
      }
    } catch {
      // The service may not yet expose this endpoint; retain user data and never infer tiers from /models.
    }
  }));
  if (requestVersion !== codeBuddyContextOptionsRequestVersion.value) return;
  codeBuddyContextWindowOptions.value = next;
  if (couldValidateStoredSelections && invalidStoredValues.length) {
    for (const task of invalidStoredValues) delete config.value.documentCodeBuddyTaskProfiles[task].contextWindow;
    await saveConfig('documentCodeBuddyTaskProfiles');
  }
}

async function checkConfiguration() {
  checking.value = true;
  configStatus.value = 'unknown';
  configStatusDetail.value = '';
  try {
    if (config.value.documentUseLocalAgent) {
      const available = await isLocalAgentServiceAvailable(config.value.documentLocalAgentUrl || 'http://127.0.0.1:8789');
      configStatus.value = available ? 'ok' : 'fail';
      configStatusDetail.value = available ? '' : '本机文学 Agent 服务不可连接';
      return;
    }
    if (config.value.documentUseServerTranslation) {
      const validUrl = /^https?:\/\//i.test(config.value.documentServerUrl || '');
      configStatus.value = validUrl ? 'ok' : 'fail';
      configStatusDetail.value = validUrl ? '远程文学翻译地址格式正常；Provider 密钥由服务端管理' : '请填写有效的文学翻译服务 URL';
      return;
    }
    if (config.value.documentProvider === 'deepseek' && !config.value.documentDeepseekApiKey) {
      configStatus.value = 'fail';
      configStatusDetail.value = '文学翻译尚未配置 DeepSeek API Key';
      return;
    }
    configStatus.value = 'ok';
    configStatusDetail.value = '文学 Provider 配置已保存';
  } catch (error) {
    configStatus.value = 'fail';
    configStatusDetail.value = error instanceof Error ? error.message : String(error);
  } finally {
    checking.value = false;
  }
}
</script>

<style scoped>
.translation-settings {
  display: grid;
  gap: .85rem;
}
.settings-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
}
.settings-heading h3 {
  margin: 0;
  font-size: 1rem;
}
.settings-heading p { margin: .25rem 0 0; line-height: 1.5; }
.muted { color: #57606a; }
.small { font-size: .78rem; }
.save-state { color: #57606a; font-size: .78rem; white-space: nowrap; }
.settings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: .75rem;
}
.setting-field {
  display: flex;
  flex-direction: column;
  gap: .3rem;
  min-width: 0;
  color: #57606a;
  font-size: .8rem;
}
.setting-field input,
.setting-field select {
  width: 100%;
  min-width: 0;
  padding: .48rem .55rem;
  border: 1px solid #d0d7de;
  border-radius: 6px;
  background: #fff;
  color: #1f2328;
  font: inherit;
  font-size: .9rem;
}
.setting-field input:focus,
.setting-field select:focus {
  outline: none;
  border-color: #0969da;
  box-shadow: 0 0 0 2px rgba(9, 105, 218, .12);
}
.setting-field small { line-height: 1.45; }
.switch-line {
  display: flex;
  align-items: center;
  gap: .55rem;
  color: #1f2328;
  cursor: pointer;
}
.switch-line input { width: 1rem; height: 1rem; accent-color: #0969da; }
.settings-subpanel {
  display: grid;
  gap: .75rem;
  padding: .85rem;
  border: 1px solid #e1e6ec;
  border-radius: 8px;
  background: #f8fafc;
}
.server-settings summary,
.strategy-settings summary {
  cursor: pointer;
  color: #57606a;
  font-size: .82rem;
  margin-bottom: .25rem;
}
.task-profile-settings { margin-top: .2rem; }
.task-profile-card {
  display: grid;
  gap: .65rem;
  padding: .85rem .75rem;
  border-top: 1px solid #d8dee4;
  border-radius: 8px;
}
.task-profile-card:nth-child(odd) {
  background: #f6f8fa;
}
.task-profile-card:nth-child(even) {
  background: #fff8f0;
}
.task-profile-heading h4, .task-profile-heading p { margin: 0; }
.task-profile-heading p { margin-top: .2rem; }
.built-in-prompt-preview pre {
  max-height: 300px;
  overflow: auto;
  margin: .55rem 0 0;
  padding: .65rem;
  border: 1px solid #d8dee4;
  border-radius: 6px;
  background: #f6f8fa;
  color: #24292f;
  font: .76rem/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.task-prompt-field textarea {
  width: 100%;
  min-width: 0;
  padding: .5rem .6rem;
  border: 1px solid #d0d7de;
  border-radius: 6px;
  background: #fff;
  color: #1f2328;
  font: inherit;
  font-size: .88rem;
  resize: vertical;
}
.strategy-settings {
  display: grid;
  gap: .65rem;
  padding-top: .75rem;
  border-top: 1px solid #e1e6ec;
}
.strategy-settings > p { margin: 0; line-height: 1.5; }
.connection-row, .connection-footer {
  display: flex;
  align-items: center;
  gap: .65rem;
  flex-wrap: wrap;
}
.connection-footer {
  padding-top: .65rem;
  border-top: 1px solid #eaeef2;
}
.connection-ok { color: #1a7f37; font-size: .78rem; }
.connection-fail { color: #a40e26; font-size: .78rem; overflow-wrap: anywhere; }
.btn {
  border: 1px solid #d0d7de;
  border-radius: 6px;
  padding: .4rem .75rem;
  background: #fff;
  color: #1f2328;
  cursor: pointer;
  font-size: .82rem;
}
.btn.primary { background: #0969da; border-color: #0969da; color: #fff; }
.btn.primary:hover { background: #0860ca; }
.btn:disabled, .link-button:disabled { opacity: .55; cursor: not-allowed; }
.link-button {
  padding: 0;
  border: 0;
  color: #0969da;
  background: transparent;
  cursor: pointer;
  font-size: .8rem;
}
@media (max-width: 640px) {
  .settings-grid { grid-template-columns: 1fr; }
  .settings-heading { flex-direction: column; }
}
</style>
