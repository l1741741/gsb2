/**
 * 配置校验：所有错误一次性收集，错误信息带具体配置项路径，
 * 例如 routes[0].closures[1].to、candidates[2].weight。
 */
import type {
  CandidateDef,
  ConfigError,
  EnemyTypeDef,
  RouteDef,
  SimConfig,
  TimeWindowDef,
} from './types.ts';

/** 聚合全部配置错误的异常，避免只看到第一个问题。 */
export class ConfigValidationError extends Error {
  readonly errors: ConfigError[];

  constructor(errors: ConfigError[]) {
    super(
      `配置校验失败，共 ${errors.length} 项：\n` +
        errors.map((error) => `  - ${error.path}: ${error.message}`).join('\n'),
    );
    this.name = 'ConfigValidationError';
    this.errors = errors;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

class Validator {
  readonly errors: ConfigError[] = [];

  private add(path: string, message: string): void {
    this.errors.push({ path, message });
  }

  requireInt(path: string, value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): void {
    if (!isInt(value)) {
      this.add(path, '必须是整数');
      return;
    }
    if (value < min || value > max) {
      this.add(path, `必须是 [${min}, ${max}] 范围内的整数，当前为 ${value}`);
    }
  }

  requireString(path: string, value: unknown): void {
    if (typeof value !== 'string' || value.length === 0) {
      this.add(path, '必须是非空字符串');
    }
  }

  requireArray(path: string, value: unknown): value is unknown[] {
    if (!Array.isArray(value)) {
      this.add(path, '必须是数组');
      return false;
    }
    return true;
  }

  requireObject(path: string, value: unknown): value is Record<string, unknown> {
    if (!isObject(value)) {
      this.add(path, '必须是对象');
      return false;
    }
    return true;
  }
}

function checkUniqueIds(
  validator: Validator,
  items: { id: unknown }[],
  pathName: string,
): Set<string> {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const path = `${pathName}[${index}].id`;
    if (!isObject(item) || typeof item.id !== 'string' || item.id.length === 0) return; // 类型错误已在别处记录
    if (seen.has(item.id)) {
      validator.errors.push({ path, message: `id "${item.id}" 重复` });
    }
    seen.add(item.id);
  });
  return seen;
}

function validateEnemyType(validator: Validator, type: EnemyTypeDef, index: number): void {
  const path = `enemyTypes[${index}]`;
  if (!validator.requireObject(path, type)) return;
  validator.requireString(`${path}.id`, type.id);
  validator.requireInt(`${path}.capacity`, type.capacity, 1);
  validator.requireInt(`${path}.lifespan`, type.lifespan, 1);
}

function validateRoute(validator: Validator, route: RouteDef, index: number): void {
  const path = `routes[${index}]`;
  if (!validator.requireObject(path, route)) return;
  validator.requireString(`${path}.id`, route.id);
  validator.requireInt(`${path}.capacity`, route.capacity, 0);
  if (!validator.requireArray(`${path}.closures`, route.closures)) return;
  route.closures.forEach((range, rangeIndex) => {
    const rangePath = `${path}.closures[${rangeIndex}]`;
    if (!validator.requireObject(rangePath, range)) return;
    validator.requireInt(`${rangePath}.from`, range.from, 0);
    validator.requireInt(`${rangePath}.to`, range.to, 0);
    if (isInt(range.from) && isInt(range.to) && range.from > range.to) {
      validator.errors.push({
        path: rangePath,
        message: `非法持续时间：from(${range.from}) 不能大于 to(${range.to})`,
      });
    }
  });
}

function validateCandidate(
  validator: Validator,
  candidate: CandidateDef,
  index: number,
  knownTypes: Set<string>,
): void {
  const path = `candidates[${index}]`;
  if (!validator.requireObject(path, candidate)) return;
  validator.requireString(`${path}.id`, candidate.id);
  validator.requireInt(`${path}.weight`, candidate.weight, 0);
  if (!validator.requireObject(`${path}.members`, candidate.members)) return;
  const entries = Object.entries(candidate.members);
  if (entries.length === 0) {
    validator.errors.push({ path: `${path}.members`, message: '候选至少包含一种敌人' });
  }
  for (const [typeId, count] of entries) {
    const memberPath = `${path}.members["${typeId}"]`;
    validator.requireInt(memberPath, count, 1);
    if (!knownTypes.has(typeId)) {
      validator.errors.push({
        path: memberPath,
        message: `引用了不存在的敌人类型 "${typeId}"`,
      });
    }
  }
}

function validateWindow(
  validator: Validator,
  window: TimeWindowDef,
  index: number,
  knownRoutes: Set<string>,
  knownCandidates: Set<string>,
): void {
  const path = `windows[${index}]`;
  if (!validator.requireObject(path, window)) return;
  validator.requireString(`${path}.id`, window.id);
  validator.requireInt(`${path}.from`, window.from, 0);
  validator.requireInt(`${path}.to`, window.to, 0);
  if (isInt(window.from) && isInt(window.to) && window.from > window.to) {
    validator.errors.push({
      path,
      message: `非法持续时间：from(${window.from}) 不能大于 to(${window.to})`,
    });
  }
  validator.requireString(`${path}.routeId`, window.routeId);
  if (typeof window.routeId === 'string' && !knownRoutes.has(window.routeId)) {
    validator.errors.push({
      path: `${path}.routeId`,
      message: `引用了不存在的路线 "${window.routeId}"`,
    });
  }
  if (!validator.requireArray(`${path}.candidates`, window.candidates)) return;
  if (window.candidates.length === 0) {
    validator.errors.push({ path: `${path}.candidates`, message: '至少需要一个候选' });
  }
  const localSeen = new Set<string>();
  window.candidates.forEach((candidateId, candidateIndex) => {
    const candidatePath = `${path}.candidates[${candidateIndex}]`;
    validator.requireString(candidatePath, candidateId);
    if (typeof candidateId !== 'string') return;
    if (!knownCandidates.has(candidateId)) {
      validator.errors.push({
        path: candidatePath,
        message: `引用了不存在的候选组合 "${candidateId}"`,
      });
    }
    if (localSeen.has(candidateId)) {
      validator.errors.push({ path: candidatePath, message: `候选 "${candidateId}" 在该时段重复` });
    }
    localSeen.add(candidateId);
  });
}

/** 校验整份配置，返回带路径的错误列表（列表为空即合法）。 */
export function validateConfig(config: unknown): ConfigError[] {
  const validator = new Validator();
  if (!validator.requireObject('$', config)) return validator.errors;
  const cfg = config as SimConfig;

  validator.requireInt('seed', cfg.seed, 0);
  validator.requireInt('horizon', cfg.horizon, 1);
  validator.requireInt('globalCapacity', cfg.globalCapacity, 0);
  validator.requireInt('maxSpawnsPerTickPerRoute', cfg.maxSpawnsPerTickPerRoute, 1);

  for (const key of ['enemyTypes', 'routes', 'candidates', 'windows']) {
    if (!validator.requireArray(key, (cfg as Record<string, unknown>)[key])) {
      // 缺数组时后续检查无法进行，直接返回。
      return validator.errors;
    }
  }
  if (!validator.requireObject('deferPolicy', cfg.deferPolicy)) return validator.errors;
  validator.requireInt('deferPolicy.retryDelay', cfg.deferPolicy.retryDelay, 1);
  validator.requireInt('deferPolicy.maxWait', cfg.deferPolicy.maxWait, 0);

  (cfg.enemyTypes as EnemyTypeDef[]).forEach((type, index) =>
    validateEnemyType(validator, type, index),
  );
  const knownTypes = checkUniqueIds(validator, cfg.enemyTypes, 'enemyTypes');

  (cfg.routes as RouteDef[]).forEach((route, index) => validateRoute(validator, route, index));
  const knownRoutes = checkUniqueIds(validator, cfg.routes, 'routes');

  (cfg.candidates as CandidateDef[]).forEach((candidate, index) =>
    validateCandidate(validator, candidate, index, knownTypes),
  );
  const knownCandidates = checkUniqueIds(validator, cfg.candidates, 'candidates');

  (cfg.windows as TimeWindowDef[]).forEach((window, index) =>
    validateWindow(validator, window, index, knownRoutes, knownCandidates),
  );
  checkUniqueIds(validator, cfg.windows, 'windows');

  // 同一路线的时间段不允许重叠，否则同一节拍的请求顺序无法仅用配置顺序表达。
  const byRoute = new Map<string, TimeWindowDef[]>();
  for (const window of cfg.windows as TimeWindowDef[]) {
    if (typeof window.routeId !== 'string' || !knownRoutes.has(window.routeId)) continue;
    const list = byRoute.get(window.routeId) ?? [];
    list.push(window);
    byRoute.set(window.routeId, list);
  }
  for (const [routeId, windows] of byRoute) {
    const sorted = [...windows].sort((a, b) => a.from - b.from);
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i].from <= sorted[i - 1].to) {
        validator.errors.push({
          path: 'windows',
          message: `路线 "${routeId}" 的时间段 "${sorted[i - 1].id}" 与 "${sorted[i].id}" 重叠`,
        });
      }
    }
  }

  return validator.errors;
}

/** 校验失败时直接抛出 {@link ConfigValidationError}。 */
export function assertValidConfig(config: unknown): SimConfig {
  const errors = validateConfig(config);
  if (errors.length > 0) throw new ConfigValidationError(errors);
  return config as SimConfig;
}
