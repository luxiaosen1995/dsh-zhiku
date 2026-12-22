/**
 * Curated speech-transcription presets owned by dsh-zhiku.
 *
 * Everything the plugin downloads or calls lives in this module: the HTTP API
 * never accepts an arbitrary URL. Model files are pinned to a Hugging Face
 * commit and verified by byte size + SHA-256. Cloud presets are fixed
 * endpoints/models too; only the user's API key is configured separately (in
 * the host credentials service, never in plugin config).
 */

export const SPEECH_MODEL_ORIGINS = Object.freeze([
  'https://huggingface.co',
  'https://hf-mirror.com',
])

const WHISPER_LANGUAGES = Object.freeze(['auto', 'zh', 'en', 'ja', 'ko'])
const AUTO_ONLY = Object.freeze(['auto'])

const WHISPER_TOKENS_SHA256 = 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126'
const WHISPER_TOKENS_BYTES = 816730

function whisperPreset({ id, name, sizeLabel, repo, revision, stem, encoderBytes, encoderSha, decoderBytes, decoderSha, note }) {
  const files = Object.freeze([
    Object.freeze({ name: `${stem}-encoder.int8.onnx`, role: 'encoder', bytes: encoderBytes, sha256: encoderSha }),
    Object.freeze({ name: `${stem}-decoder.int8.onnx`, role: 'decoder', bytes: decoderBytes, sha256: decoderSha }),
    Object.freeze({ name: `${stem}-tokens.txt`, role: 'tokens', bytes: WHISPER_TOKENS_BYTES, sha256: WHISPER_TOKENS_SHA256 }),
  ])
  return Object.freeze({
    id,
    name,
    location: 'host-local',
    source: 'zhiku',
    family: 'whisper',
    protocol: 'sherpa-onnx',
    runtime: 'sherpa-onnx',
    languages: WHISPER_LANGUAGES,
    chunkSeconds: 30,
    sizeBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    displaySize: sizeLabel,
    note,
    repo,
    revision,
    sourceUrl: `https://huggingface.co/${repo}`,
    files,
    requiresApiKey: false,
  })
}

function paraformerPreset({ id, name, sizeLabel, repo, revision, modelBytes, modelSha, tokensBytes, tokensSha, note }) {
  const files = Object.freeze([
    Object.freeze({ name: 'model.int8.onnx', role: 'model', bytes: modelBytes, sha256: modelSha }),
    Object.freeze({ name: 'tokens.txt', role: 'tokens', bytes: tokensBytes, sha256: tokensSha }),
  ])
  return Object.freeze({
    id,
    name,
    location: 'host-local',
    source: 'zhiku',
    family: 'paraformer',
    protocol: 'sherpa-onnx',
    runtime: 'sherpa-onnx',
    languages: AUTO_ONLY,
    chunkSeconds: 30,
    sizeBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    displaySize: sizeLabel,
    note,
    repo,
    revision,
    sourceUrl: `https://huggingface.co/${repo}`,
    files,
    requiresApiKey: false,
  })
}

export const LOCAL_SPEECH_PRESETS = Object.freeze([
  whisperPreset({
    id: 'zhiku-whisper-tiny',
    name: 'Whisper Tiny（多语言，INT8）',
    sizeLabel: '约 104 MB',
    repo: 'csukuangfj/sherpa-onnx-whisper-tiny',
    revision: '65176e2deb88badc814a94058666cadccc29b61c',
    stem: 'tiny',
    encoderBytes: 12937772,
    encoderSha: 'd24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434',
    decoderBytes: 89855401,
    decoderSha: 'd2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925',
    note: '轻量多语言模型，适合先试跑；体积最小。',
  }),
  whisperPreset({
    id: 'zhiku-whisper-base',
    name: 'Whisper Base（多语言，INT8）',
    sizeLabel: '约 161 MB',
    repo: 'csukuangfj/sherpa-onnx-whisper-base',
    revision: 'bb53ee204431c90d314c1cc08d28d23e5b7927cc',
    stem: 'base',
    encoderBytes: 29120534,
    encoderSha: '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11',
    decoderBytes: 130672026,
    decoderSha: '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d',
    note: '多语言，体积与效果之间取折中。',
  }),
  whisperPreset({
    id: 'zhiku-whisper-small',
    name: 'Whisper Small（多语言，INT8）',
    sizeLabel: '约 375 MB',
    repo: 'csukuangfj/sherpa-onnx-whisper-small',
    revision: '8f3c18b358db4d1f2fc1eae49d75cd20989e4309',
    stem: 'small',
    encoderBytes: 112442483,
    encoderSha: '4cbe7b22fa9026b843b60a68640c747de05bafb1a11b57edc0e66c232d9f33a9',
    decoderBytes: 262226114,
    decoderSha: 'acad50b5c782696e91b55914cc5ab4f756f1532f76e22aa6fc615f39fb69a8ee',
    note: '多语言，体积较大，下载与推理占用更高。',
  }),
  paraformerPreset({
    id: 'zhiku-paraformer-zh',
    name: 'Paraformer 中文（INT8）',
    sizeLabel: '约 227 MB',
    repo: 'csukuangfj/sherpa-onnx-paraformer-zh-2024-03-09',
    revision: '906992d326ebf0c5171cde675aa0902be9e5bc6c',
    modelBytes: 227330205,
    modelSha: '90bc03034ae1bef9575f8cc798cd1519c8be8aa9e8b458a033e32017ff4d584c',
    tokensBytes: 75354,
    tokensSha: '6c0e3b35cece259829e6cb5b8d90d13db88f61ea3a2953d11898e4b2bfd7a2e2',
    note: '中文为主的 Paraformer 模型，自动检测语言，不传语言提示。',
  }),
  paraformerPreset({
    id: 'zhiku-paraformer-zh-small',
    name: 'Paraformer 中文小型（INT8）',
    sizeLabel: '约 82 MB',
    repo: 'csukuangfj/sherpa-onnx-paraformer-zh-small-2024-03-09',
    revision: '63ddc3cd0f2810b68289a7b3876e62ef5d53d6df',
    modelBytes: 81828675,
    modelSha: '3ef6c19369b912f7caf3cef8e545c5ccd1a33d9d7ec792a46668dc41c4b229ec',
    tokensBytes: 75352,
    tokensSha: '4b2d964e18b9cf139b473003b6698fb2ed9a2a5ec55b93daa677b28f578897aa',
    note: '中文为主的小体积 Paraformer，自动检测语言。',
  }),
])

export const CLOUD_SPEECH_PRESETS = Object.freeze([
  Object.freeze({
    id: 'zhiku-qwen3-asr-flash',
    name: '通义千问 Qwen3-ASR-Flash',
    location: 'cloud',
    source: 'zhiku',
    family: 'qwen',
    protocol: 'qwen-chat-audio',
    vendor: '阿里云百炼',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    model: 'qwen3-asr-flash',
    credentialRef: 'ZHIKU_ASR_DASHSCOPE_API_KEY',
    languages: AUTO_ONLY,
    chunkSeconds: 60,
    requiresApiKey: true,
    note: '阿里云百炼；使用自己的 API Key；音频以 Base64 发送给该服务。',
  }),
  Object.freeze({
    id: 'zhiku-siliconflow-sensevoice',
    name: '硅基流动 SenseVoiceSmall',
    location: 'cloud',
    source: 'zhiku',
    family: 'siliconflow',
    protocol: 'openai-transcriptions',
    vendor: '硅基流动',
    endpoint: 'https://api.siliconflow.cn/v1/audio/transcriptions',
    model: 'FunAudioLLM/SenseVoiceSmall',
    credentialRef: 'ZHIKU_ASR_SILICONFLOW_API_KEY',
    languages: AUTO_ONLY,
    chunkSeconds: 60,
    requiresApiKey: true,
    note: '硅基流动；使用自己的 API Key；不传语言提示，由模型自动识别。',
  }),
  Object.freeze({
    id: 'zhiku-groq-whisper-turbo',
    name: 'Groq Whisper Large v3 Turbo',
    location: 'cloud',
    source: 'zhiku',
    family: 'groq',
    protocol: 'openai-transcriptions',
    vendor: 'Groq',
    endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
    model: 'whisper-large-v3-turbo',
    credentialRef: 'ZHIKU_ASR_GROQ_API_KEY',
    languages: WHISPER_LANGUAGES,
    chunkSeconds: 60,
    requiresApiKey: true,
    note: 'Groq 云端 Whisper；使用自己的 API Key；音频发送给 Groq。',
  }),
  Object.freeze({
    id: 'zhiku-openai-gpt4o-mini-transcribe',
    name: 'OpenAI GPT-4o mini Transcribe',
    location: 'cloud',
    source: 'zhiku',
    family: 'openai',
    protocol: 'openai-transcriptions',
    vendor: 'OpenAI',
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    model: 'gpt-4o-mini-transcribe',
    credentialRef: 'ZHIKU_ASR_OPENAI_API_KEY',
    languages: WHISPER_LANGUAGES,
    chunkSeconds: 60,
    requiresApiKey: true,
    note: 'OpenAI 云端转写；使用自己的 API Key；需要可访问 openai.com 的网络。',
  }),
])

export const SPEECH_PRESETS = Object.freeze([...LOCAL_SPEECH_PRESETS, ...CLOUD_SPEECH_PRESETS])
export const SPEECH_PRESET_BY_ID = new Map(SPEECH_PRESETS.map((preset) => [preset.id, preset]))

export function getSpeechPreset(id) {
  return typeof id === 'string' ? SPEECH_PRESET_BY_ID.get(id) || null : null
}

export function speechPresetIds() {
  return SPEECH_PRESETS.map((preset) => preset.id)
}

/** Build the pinned download URL for one catalog file under an allowed origin. */
export function speechModelFileUrl(preset, file, origin) {
  const base = String(origin || '').replace(/\/+$/, '')
  if (!SPEECH_MODEL_ORIGINS.includes(base)) throw new Error('SPEECH_MODEL_ORIGIN_NOT_ALLOWED')
  const fileName = typeof file?.name === 'string' ? file.name : ''
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new Error('SPEECH_MODEL_FILE_INVALID')
  }
  const safeRepo = encodeURI(String(preset.repo)).replace(/%2F/g, '/')
  return `${base}/${safeRepo}/resolve/${encodeURIComponent(preset.revision)}/${encodeURIComponent(fileName)}`
}
