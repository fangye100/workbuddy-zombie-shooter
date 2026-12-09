/** 场景网格和地图单元使用同一套子网格绑定格式及诊断。 */
export function validateMaterialBindings(
  materials: unknown, at: string, err: (path: string, code: string, message: string) => void,
): void {
  if (!Array.isArray(materials)) {
    err(`${at}/materials`, 'E_MESH_MATERIALS', 'materials 必须是数组');
    return;
  }
  materials.forEach((b, bi) => {
    const bt = `${at}/materials/${bi}`;
    const match = b?.match;
    if (typeof match !== 'object' || match === null) {
      err(`${bt}/match`, 'E_BIND_MATCH', '材质绑定缺少 match');
      return;
    }
    // 取成 unknown 再判：直接用 match.by 判别式窄化会让 else 分支塌成 never，
    // 那里还要读它拼错误信息（TS2339）。文件是外部输入，本来就不能信类型。
    const by: unknown = match.by;
    if (by === 'index') {
      if (typeof match.value !== 'number' || !Number.isInteger(match.value)) {
        err(`${bt}/match/value`, 'E_BIND_MATCH_INDEX', 'match.by=index 时 value 必须是整数');
      }
    } else if (by === 'primitiveKey' || by === 'nodePath' || by === 'nodeName') {
      if (typeof match.value !== 'string') {
        err(`${bt}/match/value`, 'E_BIND_MATCH_STR', `match.by=${String(by)} 时 value 必须是字符串`);
      }
    } else {
      err(`${bt}/match/by`, 'E_BIND_MATCH_BY', `未知的匹配方式：${String(by)}`);
    }
    // binding 递归判定（override 嵌套，深度上限防环）
    const checkRef = (r: unknown, path: string, depth: number): void => {
      if (depth > 8) {
        err(path, 'E_BIND_DEEP', '材质绑定嵌套超过 8 层，疑似环');
        return;
      }
      if (typeof r !== 'object' || r === null) {
        err(path, 'E_BIND_REF', 'binding 缺失或不是对象');
        return;
      }
      const b = r as { type?: string; id?: unknown; base?: unknown };
      if (b.type === 'shared') {
        if (typeof b.id !== 'string' || b.id.length === 0) {
          err(`${path}/id`, 'E_BIND_ID', 'shared 绑定必须有非空 id');
        }
      } else if (b.type === 'instance') {
        if (typeof b.id !== 'string' || b.id.length === 0) {
          err(`${path}/id`, 'E_BIND_ID', 'instance 绑定必须有非空 id');
        }
        if (typeof b.base !== 'string' || b.base.length === 0) {
          err(`${path}/base`, 'E_BIND_BASE', 'instance 绑定必须有非空 base');
        }
      } else if (b.type === 'override') {
        if (!('patch' in b) || !b.patch || typeof b.patch !== 'object' || Array.isArray(b.patch)) {
          err(`${path}/patch`, 'E_BIND_PATCH', '材质覆盖必须提供 patch 对象');
        }
        checkRef(b.base, `${path}/base`, depth + 1);
      } else {
        err(`${path}/type`, 'E_BIND_TYPE', `未知的绑定类型：${String(b.type)}`);
      }
    };
    checkRef(b?.material, `${bt}/material`, 0);
  });
}
