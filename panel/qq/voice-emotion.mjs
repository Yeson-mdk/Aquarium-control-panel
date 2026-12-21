/**
 * 语音情绪提示词词库（BreezeBlue 的 instructions 字段）
 *
 * 来源：B站《教你把 AI 变成软乎乎小哭包》（破晓手记·大肥鱼调音日记，BV1ex1Cz5EPy）
 * + 2026-12-15 语音生成分享会纪要。核心：同一台词、同一音色，不换声线，
 * 只在情绪提示词里加哽咽 / 鼻音 / 吸气 / 颤音，把普通念白调成四种哭腔。
 *
 * 落地要点（官方文档 voice-instruction-prompting）：
 *   - 台词放 text，情绪描述放 instructions —— 描述写进 text 会被念出来，效果相反；
 *   - instructions 要与 text 同语言（中文台词配中文指令），不自动翻译；
 *   - voice_settings.guidance_scale 控制跟随强度，情绪场景 1~3 起步，接受 1~10。
 *
 * 和 12-11 已接的「标点调情绪」是两层、可叠加，不冲突：
 *   标点层 = 改 text 本身（急切用短句叠字、试探留「……」、想软句尾加呀/啦/嘛）
 *   提示词层 = 改 instructions（哽咽 / 鼻音 / 吸气 / 颤音），台词一个字不动
 * 号主原话："上一期改文本符号，这一期改情绪提示词，两者可以叠加使用"。
 *
 * 只给 BreezeBlue 用：微软 Edge 的 SSML 没有 instructions 字段，那边忽略 emotion，
 * 情绪仍走原来的标点 / 语气词规则，不会报错。
 */

/** 给模型选的档位名（send_voice 的 emotion 参数枚举） */
export const EMOTION_KEYS = ['cry', 'hold', 'plead', 'comfort'];

/**
 * 四类哭腔：label 给面板展示，instructions 是发给 BreezeBlue 的表演指令，
 * guidanceScale 是该情绪建议的跟随强度（强情绪给高一点，仍在官方 1~3 起步区间）。
 *
 * 每条只写两三个方向（境况 / 情绪边界 / 发声状态），不堆满五个维度——
 * 官方指南说"two or three useful decisions are often enough"，堆多了容易互相打架。
 */
export const EMOTIONS = {
  cry: {
    label: '带哽咽的小哭腔',
    instructions: '声音带上轻微的哽咽感和小哭腔，鼻音稍重，夹着一点吸气感；情绪是委屈但还压着、没放开，别哭出声。',
    guidanceScale: 2,
  },
  hold: {
    label: '强忍眼泪·嘴硬否认',
    instructions: '嘴上在硬撑着否认，声音却绷不住：微微哽咽、浓重鼻音、带吸气感，像眼泪在眼眶打转还不肯认。嘴硬和哭腔同时都在。',
    guidanceScale: 2,
  },
  plead: {
    label: '做错事·撒娇求饶',
    instructions: '委屈巴巴的，带一点颤音求饶，语速放慢，小心翼翼的撒娇语气；像做错了事想哄人，不是真难过。',
    guidanceScale: 2,
  },
  comfort: {
    label: '受委屈·绷不住求安慰',
    instructions: '情绪顶到绷不住了：抽泣、哭腔、鼻音颤抖、尾音下沉；像刚被说了一顿，撑不住了想求抱抱。',
    guidanceScale: 3,
  },
};

/** 取某个档位；非法值一律返回 null（调用方就当没传，静默老行为） */
export function emotionOf(key) {
  const k = String(key || '').trim();
  return EMOTIONS[k] || null;
}

/** 面板展示用，非法值返回空串 */
export function emotionLabel(key) {
  return emotionOf(key)?.label || '';
}
