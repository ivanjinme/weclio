const en = {
  toolbar: "Trajectory controls", duration: "Duration", timed: "Use actual duration",
  equal: "Use equal width", unknown: "Duration unknown", turns: "Turns", calls: "Calls",
  subCalls: "Sub-calls", collapse: "Collapse", expand: "Expand", search: "Search trajectory",
  searchHint: "Search…", overview: "Trajectory overview", zoomHelp: "Scroll or use + and − to zoom. Use arrow keys to move between records. Drag to select a range; press Escape to clear.",
  tools: "Tools", model: "Model", step: "Step", turn: "Turn", input: "Input", output: "Output",
  thinking: "Thinking", time: "Time", event: "Event", user: "User", assistant: "Assistant",
  tool: "Tool", other: "Other", running: "Running", success: "Succeeded", error: "Failed",
  aborted: "Aborted", missing: "No result recorded", load: "Load earlier records", loading: "Loading earlier records…",
  empty: "No execution records yet", noMatches: "No records match these filters", clear: "Clear filters", backToRecent: "Back to recent records",
  details: "Event details", summary: "Summary", payload: "Payload", result: "Result", timing: "Timing",
  schema: "Schema", schemaParameters: "Parameters",
  timestamp: "Timestamp", close: "Close details", fullText: "View full text", lessText: "Show preview",
  noTiming: "No timing data", status: "Status", selection: "Clear selected range",
  thinkingBlock: "Thinking block", loadingThinking: "Loading thinking…", thinkingUnavailable: "Thinking content unavailable", retry: "Try again",
  usage: "Usage", usageTokens: "Tokens", usageCost: "Cost (USD)", usageCacheRead: "Cache read", usageCacheWrite: "Cache write",
  usageCacheWrite1h: "Cache write (1h)", usageReasoning: "Reasoning", usageTotal: "Total", billedTotal: "Billed total", estimatedTotal: "Estimated total",
};

const zh: typeof en = {
  toolbar: "轨迹控件", duration: "耗时", timed: "使用实际时长", equal: "使用等宽", unknown: "耗时未知",
  turns: "轮次", calls: "调用", subCalls: "子调用", collapse: "收起", expand: "展开", search: "搜索轨迹",
  searchHint: "搜索…", overview: "轨迹概览", zoomHelp: "滚动或按 + 和 − 缩放。用方向键在记录间移动。拖选区间，按 Esc 清除。",
  tools: "工具", model: "模型", step: "步骤", turn: "轮次", input: "输入", output: "输出",
  thinking: "思考", time: "时间", event: "事件", user: "用户", assistant: "助手", tool: "工具",
  other: "其他", running: "运行中", success: "成功", error: "失败", aborted: "已中止",
  missing: "无结果记录", load: "加载更早记录", loading: "正在加载更早记录…", empty: "还没有执行记录",
  noMatches: "没有符合条件的记录", clear: "清除筛选", backToRecent: "回到最近记录", details: "事件详情", summary: "概览",
  payload: "入参", result: "结果", timing: "耗时", timestamp: "时间戳", close: "关闭详情",
  schema: "定义", schemaParameters: "参数",
  fullText: "查看全文", lessText: "显示预览", noTiming: "没有计时数据", status: "状态", selection: "清除所选区间",
  thinkingBlock: "思考块", loadingThinking: "正在加载思考…", thinkingUnavailable: "思考内容不可用", retry: "重试",
  usage: "用量", usageTokens: "Token 数", usageCost: "费用（美元）", usageCacheRead: "缓存读取", usageCacheWrite: "缓存写入",
  usageCacheWrite1h: "缓存写入（1 小时）", usageReasoning: "推理", usageTotal: "合计", billedTotal: "实扣合计", estimatedTotal: "预估合计",
};

export type Labels = typeof en;
export const trajectoryLabels = { en, "zh-CN": zh };
