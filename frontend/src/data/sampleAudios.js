const BASE_URL = import.meta.env.BASE_URL

export const SAMPLE_AUDIOS = [
  {
    id: 'belt',
    title: '强混高音片段（Belting）',
    tag: '高音支撑与共鸣张力',
    duration: '00:08',
    description: '观察高音区音准稳定度、喉位放松程度与胸混共鸣支撑。',
    url: `${BASE_URL}samples/sample-belt.wav`,
    filename: 'sample-belt.wav',
    mimeType: 'audio/wav',
  },
  {
    id: 'breathy',
    title: '气声控制片段（Breathy）',
    tag: '气息续航与声带闭合',
    duration: '00:08',
    description: '观察气声比例是否过重、是否存在漏气及气息托举问题。',
    url: `${BASE_URL}samples/sample-breathy.wav`,
    filename: 'sample-breathy.wav',
    mimeType: 'audio/wav',
  },
  {
    id: 'lyrical',
    title: '抒情慢板乐句（Slow Forte）',
    tag: '乐句连贯与动态强弱',
    duration: '00:12',
    description: '观察长句尾音续航、音高走线平稳度与情感层次变化。',
    url: `${BASE_URL}samples/sample-lyrical.wav`,
    filename: 'sample-lyrical.wav',
    mimeType: 'audio/wav',
  },
]
