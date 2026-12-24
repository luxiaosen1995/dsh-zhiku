/**
 * Team collaboration capability probe for the editorial pipeline.
 *
 * The installed host exposes low-level services (AgentRegistry, permission
 * presets, a shared Team task board), not a public primitive that creates a
 * restricted, disposable team member from a plugin. Creating a normal Agent
 * would compose the host's own system/tool prompt and inherit host tools; the
 * plugin root is not an agent-scoped context and must not attempt to strip
 * those prompts or tools after the fact. We therefore report the capability as
 * unavailable instead of pretending that a direct stream call is a team.
 */
export const TEAM_UNAVAILABLE_CODE = 'EDITORIAL_TEAM_UNAVAILABLE'

function serviceOf(ctx, name) {
  if (!ctx) return undefined
  const direct = ctx[name]
  if (direct !== undefined) return direct
  if (typeof ctx.get === 'function') {
    try { return ctx.get(name) ?? undefined } catch { return undefined }
  }
  return undefined
}

function hasMethods(service, methods) {
  return Boolean(service && methods.every((name) => typeof service[name] === 'function'))
}

/** Safe to expose to UI. Never returns true without an explicit, safe runner. */
export function editorialTeamCapability(ctx = {}) {
  const agents = serviceOf(ctx, 'agents')
  const permissionPresets = serviceOf(ctx, 'permissionPresets')
  const agentTeams = serviceOf(ctx, 'agentTeams')
  const missing = []
  if (!hasMethods(agents, ['create', 'get'])) missing.push('agents.create/get')
  if (!hasMethods(permissionPresets, ['catalog', 'set'])) missing.push('permissionPresets.catalog/set')
  if (!hasMethods(agentTeams, ['isEnabled', 'listTasks'])) missing.push('agentTeams.isEnabled/listTasks')
  const hostServicesPresent = missing.length === 0
  const reasons = []
  if (!hostServicesPresent) reasons.push('当前宿主上下文缺少公开的团队服务方法：' + missing.join('、'))
  reasons.push('宿主公开的 AgentRegistry 用于创建普通 Agent，插件根上下文不是 agent 作用域，不能取得可安全 restrict 工具集的 agent.ctx')
  reasons.push('宿主没有公开面向插件的受限团队成员任务运行入口；直接创建普通 Agent 会带入宿主系统/工具提示并继承宿主工具，无法保证不暴露账号写入或插件写工具')
  reasons.push('不将直连模型调用冒充团队模式')
  return {
    available: false,
    code: TEAM_UNAVAILABLE_CODE,
    message: '团队协作模式当前不可用：' + reasons[0] + '。已拒绝执行，本次没有退回直连模型，也没有生成笔记。',
    reason: reasons.join('；'),
    reasons,
    missing,
    hostServicesPresent,
    isolation: 'unavailable',
    checkedAt: new Date().toISOString(),
  }
}

