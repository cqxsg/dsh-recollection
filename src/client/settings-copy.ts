import type { RecallPreferences } from '../shared/settings.js';

export type Field = keyof RecallPreferences | 'prewarm';
type Labels = Record<Field, [title: string, description: string]>;

export const zh = {
  range: '检索范围', pages: '检索与阅读', advanced: '高级设置',
  reset: '恢复默认设置', discard: '放弃修改', save: '保存修改', saving: '正在保存…', saved: '已保存',
  records: '条', calls: '次', info: '查看说明',
  loading: '正在加载设置…', unavailable: '当前无法读取回想设置。', readOnly: '当前配置只读。',
  conflict: '配置已在其他位置更新。请放弃修改以获取最新设置，再重新编辑。',
  failed: 'DSH 未接受本次修改。草稿已保留，请检查配置后重试。',
  offline: '未能连接到 DSH 确认保存结果。草稿已保留，请在连接恢复后重试。',
  positive: '请输入大于 0 的整数', nonnegative: '请输入大于或等于 0 的整数', cache: '请输入 1 至 1,024 之间的整数',
  searchWarning: '压缩上下文时，DSH 默认会裁剪超过 8,192 个字符的工具结果。页预算超过 2,000 tokens 后，搜索结果可能被裁剪。',
  readWarning: '压缩上下文时，DSH 默认会裁剪超过 8,192 个字符的工具结果。页预算超过 2,000 tokens 后，原文读取结果可能被裁剪。',
  fields: {
    compatibilityMode: ['兼容模式', '使用第三方插件替代 DSH 的原生上下文压缩时，建议开启兼容模式。为减少重复检索，回想默认仅检索 DSH 已移出上下文的原文。第三方插件接管压缩后，DSH 可能不再生成相应的压缩记录，导致默认检索范围为空。'],
    previewTokens: ['单条命中预览长度', '控制每条搜索结果中原文预览的长度。预览过短可能影响模型对记录相关性的判断。'],
    searchPageTokens: ['搜索结果页预算', '控制每页搜索结果的总长度。增大预算可以让单页容纳更多搜索结果。'],
    readPageTokens: ['原文读取页预算', '控制每次读取原文时返回的内容总长度。增大预算可以减少读取长篇原文所需的翻页次数。'],
    contextBefore: ['前文记录数', '指定模型读取原文时可一并查看的前文条数，用于了解讨论背景、明确原文中的指代关系。'],
    contextAfter: ['后文记录数', '指定模型读取原文时可一并查看的后文条数，用于核实相关结论在后续讨论中是否有补充或更正。'],
    searches: ['每轮最大搜索次数', '设置模型在一轮回复中最多可以发起的搜索次数。'],
    shared: ['每轮共享调用额度', '搜索、读取原文和额外翻阅搜索结果共用这份额度。模型可以根据任务需要，在查找线索和深入阅读原文之间灵活分配调用次数。'],
    freePages: ['单次搜索续页额度', '为每次搜索单独提供一定次数的翻页机会。当搜索结果较多时，模型可以查看更多记录，同时将共享调用额度留给后续搜索和原文读取。'],
    paidPages: ['每轮额外搜索续页次数', '单次搜索的续页额度用完后，模型可以使用共享调用额度继续翻页。此项控制一轮回复中所有搜索的额外翻页总次数。'],
    cacheMiB: ['历史缓存预算', '缓存已加载的历史记录，减少重复加载，缩短后续回想的等待时间。此项设置所有会话共用的缓存容量。'],
    prewarm: ['历史预热', '开启后，插件在打开会话时提前准备历史记录，可缩短首次回想的等待时间。'],
  } satisfies Labels,
};

export const en: typeof zh = {
  range: 'Search scope', pages: 'Search and reading', advanced: 'Advanced settings',
  reset: 'Restore defaults', discard: 'Discard changes', save: 'Save changes', saving: 'Saving…', saved: 'Saved',
  records: 'records', calls: 'calls', info: 'About',
  loading: 'Loading settings…', unavailable: 'Recall settings are unavailable.', readOnly: 'These settings are read-only.',
  conflict: 'Settings changed elsewhere. Discard your draft to load the latest settings before editing again.',
  failed: 'DSH declined the changes. Your draft is still here. Check the settings and try again.',
  offline: 'Could not reach DSH to confirm the save. Your draft is still here. Retry when connected.',
  positive: 'Enter a whole number greater than 0.', nonnegative: 'Enter a whole number of 0 or more.', cache: 'Enter a whole number from 1 to 1,024.',
  searchWarning: 'By default, DSH trims tool results longer than 8,192 characters during compaction. Above 2,000 tokens, search results may be cut short.',
  readWarning: 'By default, DSH trims tool results longer than 8,192 characters during compaction. Above 2,000 tokens, the original text returned by a read may be cut short.',
  fields: {
    compatibilityMode: ['Compatibility mode', 'We recommend enabling this mode if a third-party plugin replaces DSH’s built-in context compaction. To reduce duplicate results, Recall normally searches only original text that DSH has removed from context. DSH may not record compactions handled by another plugin, leaving the default search scope empty.'],
    previewTokens: ['Preview length per hit', 'Controls how much original text appears in each search result. A short preview can make it harder for the model to judge whether a record is relevant.'],
    searchPageTokens: ['Search page budget', 'Controls the total length of each page of search results. A larger budget lets more results fit on a page.'],
    readPageTokens: ['Read page budget', 'Controls how much content each read returns. A larger budget can reduce the number of pages needed to read a long passage.'],
    contextBefore: ['Preceding records', 'Sets how many earlier records the model can read alongside a match to understand the background and resolve references.'],
    contextAfter: ['Following records', 'Sets how many later records the model can read alongside a match to check for additions or corrections.'],
    searches: ['Searches per turn', 'Sets the maximum number of searches the model can run in one reply.'],
    shared: ['Shared calls per turn', 'Searches, reads and extra pages of search results share this allowance. The model can divide these calls between finding leads and reading the original text in detail.'],
    freePages: ['Included pages per search', 'Each search gets its own allowance for additional pages. When there are many results, the model can review more records and save shared calls for further searches and reads.'],
    paidPages: ['Extra search pages per turn', 'Once a search uses its included pages, the model can use shared calls to keep paging through the results. This sets the total number of extra pages available across all searches in one reply.'],
    cacheMiB: ['History cache budget', 'Caching history lets Recall reuse records it has already loaded, reducing the wait for later requests. This sets the cache size shared by all conversations.'],
    prewarm: ['Preload history', 'When enabled, Recall prepares history as you open a conversation, which can shorten the wait for the first recall request.'],
  },
};
