/** Existing installed ASR artifact pins. Shared data only; no installer, DB, network or model execution. */
export const ASR_RUNTIME_VERSION = '1.13.8'
export const ASR_DECODER_SANDBOX_SHA = 'edd5daa080db8f9711a3b9782c391ceff8bdf5b33b2acf8fab1f74b48149ce48'
const MS = 'https://www.modelscope.cn/models'
export const ASR_MODELS = {
  vad: {
    file: 'silero_vad.onnx',
    size: 2327524,
    sha256: '2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f',
    urls: [`${MS}/pengzhendong/silero-vad/resolve/master/silero_vad.onnx`]
  },
  tokens: {
    file: 'sense-voice-2024-07-17/tokens.txt',
    size: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    urls: [
      `${MS}/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master/tokens.txt`,
      'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt'
    ]
  },
  model: {
    file: 'sense-voice-2024-07-17/model.int8.onnx',
    size: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    urls: [
      `${MS}/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master/model.int8.onnx`,
      'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx'
    ]
  }
}
