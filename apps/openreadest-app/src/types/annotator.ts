export type AnnotationToolType =
  | 'copy'
  | 'highlight'
  | 'annotate'
  | 'search'
  | 'dictionary'
  | 'wikipedia'
  | 'translate'
  | 'tts'
  | 'proofread'
  // Wave 1-2 预留：金句卡片与全局高亮由对应功能包注册，P0.2 不提供 UI 实现。
  | 'quote-card'
  | 'global-highlight';
