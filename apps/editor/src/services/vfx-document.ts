import { validateVfxAsset, migrateVfxAsset, type VfxAsset } from '@aether/scene';
import { AuthorResourceDocument } from './author-resource-document';

/** 原 VFX 公开入口保留；历史/CAS实现与其它类型化资产共用。 */
export class VfxDocument extends AuthorResourceDocument<VfxAsset> {
  constructor(path: string, asset: VfxAsset, {preserveSourceVersion = false} = {}) {
    const version = asset?.version;
    const validate = (value: unknown) => {
      if (preserveSourceVersion) {
        if (value && typeof value === 'object' && Object.hasOwn(value, 'graph')) return ['此资源以图为真源，请使用 VFX · 可视节点图'];
        if ((value as VfxAsset | null)?.version !== version) return [`编辑期间不能改变 VFX 源版本 v${version}`];
      }
      return validateVfxAsset(value);
    };
    super(path, asset, { label: 'VFX', validate, migrate: preserveSourceVersion ? value => {
      const errors = validate(value);
      if (errors.length) throw new Error(errors.join('；'));
      // 校验原版本，所有可选字段与未选条目按源保留。
      return structuredClone(value) as VfxAsset;
    } : migrateVfxAsset });
  }
}
