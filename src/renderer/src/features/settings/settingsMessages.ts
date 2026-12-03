const zh = {
  failed: '未能保存设置',
  retained: '当前页面和未保存的内容已保留。请重试，或继续编辑后再离开。',
  retry: '重试保存',
  edit: '继续编辑',
  discard: '丢弃并离开',
  discardTitle: '丢弃未保存的修改？',
  discardDescription: '尚未保存的设置会被丢弃；放弃人工修改需要单独确认，已保存的数据会保留。',
  saving: '正在保存设置…',
  manualTitle: '离开前如何处理人工修改？',
  manualDescription:
    '保留会核验当前权限并保存完整草稿，返回或重启后按当前权限恢复；保存失败时不会离开。草稿保留不等于提交业务修改，解析草稿不会构建候选或使修改生效。放弃会丢弃工作草稿，原件和生效索引保留。',
  manualKeep: '保留草稿并离开',
  manualDiscard: '放弃草稿并离开',
  manualStay: '继续编辑',
  manualFailed: '未能处理草稿，当前页面已保留。',
  manualSessionOnly:
    '这些未提交草稿仅保留在本次应用会话中，暂时无法保留后切库或退出。请先提交、继续编辑，或明确选择放弃；当前页面和草稿仍在。',
  nameRequired: '请输入名字（最多 60 个字符）',
  amountInvalid: '请输入 0 到 100000000 之间的金额，留空表示不限。',
  rateInvalid: '请输入大于 0 且不超过 10000000 的汇率。',
  portInvalid: '端口必须是 1024 到 65535 之间的整数。',
  keepInvalid: '保留数量必须是 1 到 100 之间的整数。'
}
const en: typeof zh = {
  failed: 'Settings could not be saved',
  retained: 'This page and your unsaved changes are still here. Retry, or continue editing before leaving.',
  retry: 'Retry save',
  edit: 'Continue editing',
  discard: 'Discard and leave',
  discardTitle: 'Discard unsaved changes?',
  discardDescription:
    'Unsaved settings will be discarded. Discarding manual changes requires a separate draft decision; saved data is kept.',
  saving: 'Saving settings…',
  manualTitle: 'How should these manual changes be handled?',
  manualDescription:
    'Keep checks current permissions and saves complete drafts for authorized recovery when you return or restart. A failed save keeps this page open. Retaining a draft does not submit business changes; parsing drafts do not build or activate a candidate. Discard leaves originals and the serving index intact.',
  manualKeep: 'Keep draft and leave',
  manualDiscard: 'Discard draft and leave',
  manualStay: 'Continue editing',
  manualFailed: 'The draft could not be handled. This page is still open.',
  manualSessionOnly:
    'These unsubmitted drafts are kept only in this app session and cannot yet be retained across a library switch or exit. Submit them, continue editing, or explicitly discard them. This page and the drafts are still here.',
  nameRequired: 'Enter a name (up to 60 characters)',
  amountInvalid: 'Enter an amount between 0 and 100000000, or leave blank for no limit.',
  rateInvalid: 'Enter a rate greater than 0 and no more than 10000000.',
  portInvalid: 'Enter a whole-number port from 1024 to 65535.',
  keepInvalid: 'Enter a whole-number retention count from 1 to 100.'
}
export const settingsMessages = (language: string): typeof zh => (language.startsWith('zh') ? zh : en)
