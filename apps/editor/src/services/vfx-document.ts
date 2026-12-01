import { VFX_VERSION, validateVfxAsset, migrateVfxAsset, type VfxAsset } from '@aether/scene';
import { AuthorResourceDocument } from './author-resource-document';

/** 原 VFX 公开入口保留；历史/CAS实现与其它类型化资产共用。 */
export class VfxDocument extends AuthorResourceDocument<VfxAsset> {
  constructor(path: string, asset: VfxAsset, {currentOnly = false} = {}) {
    const validate = (value: unknown) => {
      if (currentOnly && (value as VfxAsset | null)?.version !== VFX_VERSION) {
        return [`粒子工作区仅编辑 v${VFX_VERSION}；旧版请使用原 VFX · 资源与预览入口`];
      }
      return validateVfxAsset(value);
    };
    super(path, asset, { label: 'VFX', validate, migrate: currentOnly ? value => {
      const errors = validate(value);
      if (errors.length) throw new Error(errors.join('；'));
      // 当前版本源保真：不替未选中的条目补可选默认值。
      return structuredClone(value) as VfxAsset;
    } : migrateVfxAsset });
  }
}
