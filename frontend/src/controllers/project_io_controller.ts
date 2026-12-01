/**
 * @file project_io_controller.ts
 * @brief 企业级 `.geoproj` 工程文件生命周期管理（新建 / 打开 / 保存 / 另存为 / 容错恢复引擎）
 *
 * 工程健壮性核心保障：
 *   1. 【原子防损保存】：构造符合 `GEOPROJ_SCHEMA_VERSION` 契约的完整工程 JSON 快照，
 *      调用 Tauri 原生 `saveProjectFile`（内部先写 `.tmp` + `sync_all()` 刷盘 + `.bak` 备份替换），
 *      彻底杜绝意外断电导致工程损坏；
 *   2. 【智能槽位重映射与缺文件降级恢复】：
 *      打开历史 `.geoproj` 时，依次重新装载每期 `.dat` / `.sjw` 并维护 `oldSlot -> newSlot` 精确映射表；
 *      若某个外部测绘数据文件在磁盘上被移动或删除，不中断整份工程打开，而是记录清晰中文告警并完整恢复
 *      其余期数、全部 CAD 矢量线、放坡配置与算量报告；
 *   3. 【未保存改动保护】：新建工程或打开其他工程前检测 `ctx.isProjectDirty`，主动弹窗提示避免误丢进度。
 */

import { CadElevationMode, CadPolylineEntity } from '../cad/cad_types';
import { SlotId } from '../types/geo_protocol';
import {
  createDefaultDisplaySettings,
  createDefaultGradingConfig,
  GeoProjectFileData,
  GEOPROJ_APP_VERSION,
  GEOPROJ_SCHEMA_VERSION,
  parseAndValidateProjectFile,
  SavedGradingConfig,
  SavedPeriodEntry,
} from '../types/project_schema';
import { AppSharedContext, extractShortFileName, stripFileExtension } from './app_state';

export interface ProjectIoHooks {
  getCadEntitiesSnapshot: () => CadPolylineEntity[];
  getCadDrawConfig: () => { elevationMode: CadElevationMode; uniformGlobalZ: number };
  restoreCadEntities: (
    entities: CadPolylineEntity[],
    drawConfig: { elevationMode: CadElevationMode; uniformGlobalZ: number }
  ) => void;
  getGradingConfigSnapshot: () => SavedGradingConfig;
  applyGradingConfig: (cfg: SavedGradingConfig) => void;
  importSavedPeriodEntry: (entry: SavedPeriodEntry) => Promise<SlotId>;
  clearAllPeriodsAndWorkspace: () => Promise<void>;
  applyDisplaySettingsToUi: () => void;
  refreshUndoRedoButtons: () => Promise<void>;
}

export class ProjectIoController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: ProjectIoHooks;
  private isProjectBusy = false;

  constructor(ctx: AppSharedContext, hooks: ProjectIoHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    document.getElementById('btn-proj-new')?.addEventListener('click', () => {
      void this.handleNewProject();
    });
    document.getElementById('btn-proj-open')?.addEventListener('click', () => {
      void this.handleOpenProject();
    });
    document.getElementById('btn-proj-save')?.addEventListener('click', () => {
      void this.handleSaveProject(false);
    });
    document.getElementById('btn-proj-save-as')?.addEventListener('click', () => {
      void this.handleSaveProject(true);
    });

    // 支持标准 Ctrl+S 快捷保存工程
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void this.handleSaveProject(e.shiftKey);
      }
    });
  }

  public renameProject(newName: string): void {
    const trimmed = newName.trim();
    if (!trimmed) return;
    this.ctx.projectName = trimmed;
    this.ctx.markProjectDirty();
    this.ctx.syncProjectHeaderBadge();
  }

  /**
   * 新建空白土方工程（若当前工程有未保存更改，先提示用户确认）
   */
  public async handleNewProject(): Promise<void> {
    if (this.isProjectBusy) return;
    if (this.ctx.isProjectDirty) {
      const ok = window.confirm('当前工程尚有未保存的更改，确定放弃并新建空白工程吗？');
      if (!ok) return;
    }

    this.isProjectBusy = true;
    try {
      await this.hooks.clearAllPeriodsAndWorkspace();
      this.ctx.projectName = '未命名土方工程';
      this.ctx.projectFilePath = null;
      this.ctx.earthworkTasks.length = 0;
      this.ctx.nextEarthworkTaskSeq = 1;
      this.ctx.displaySettings = createDefaultDisplaySettings();

      this.hooks.applyGradingConfig(createDefaultGradingConfig());
      this.hooks.applyDisplaySettingsToUi();
      this.ctx.clearProjectDirty();
      this.ctx.setInspectorTarget({ kind: 'overview' });
      this.ctx.setStatus('已新建空白土方工程，请点击“导入点云/SJW”开始第一步作业');
    } catch (err) {
      this.ctx.reportError('PROJECT_IO', '新建工程失败', err);
    } finally {
      this.isProjectBusy = false;
    }
  }

  /**
   * 保存或另存为 `.geoproj` 工程文件
   */
  public async handleSaveProject(forceSaveAs: boolean): Promise<void> {
    if (this.isProjectBusy) return;

    let targetPath = forceSaveAs ? null : this.ctx.projectFilePath;
    if (!targetPath) {
      const defaultName = `${this.ctx.projectName.replace(/[\\/:*?"<>|]+/g, '_')}.geoproj`;
      targetPath = await this.ctx.bridge.pickSaveProjectDialog(
        '保存 GeoStudio 3D 工程文件 (.geoproj)',
        defaultName
      );
      if (!targetPath) return;
    }

    this.isProjectBusy = true;
    try {
      const shortName = extractShortFileName(targetPath);
      if (this.ctx.projectName === '未命名土方工程') {
        this.ctx.projectName = stripFileExtension(shortName);
      }

      const payload = this.buildProjectSnapshot();
      const jsonText = JSON.stringify(payload, null, 2);
      const bytes = await this.ctx.bridge.saveProjectFile(targetPath, jsonText);

      this.ctx.projectFilePath = targetPath;
      this.ctx.clearProjectDirty();
      this.ctx.notifyInspectorChanged();
      this.ctx.setStatus(
        `工程已保存: ${shortName} (${(bytes / 1024).toFixed(1)} KB, 包含 ${payload.periods.length} 期数据与 ${payload.cadEntities.length} 个矢量对象)`
      );
    } catch (err) {
      this.ctx.reportError('PROJECT_IO', '保存工程文件失败', err, { targetPath });
    } finally {
      this.isProjectBusy = false;
    }
  }

  /**
   * 打开 `.geoproj` 工程文件并完整恢复多期曲面、CAD 矢量、放坡参数、算量报告与视口状态
   */
  public async handleOpenProject(): Promise<void> {
    if (this.isProjectBusy) return;
    if (this.ctx.isProjectDirty) {
      const ok = window.confirm('当前工程尚有未保存的更改，打开其他工程将覆盖当前工作区，是否继续？');
      if (!ok) return;
    }

    const filePath = await this.ctx.bridge.pickOpenProjectDialog(
      '打开 GeoStudio 3D 工程文件 (.geoproj)'
    );
    if (!filePath) return;

    this.isProjectBusy = true;
    try {
      this.ctx.setStatus(`正在读取工程文件 ${extractShortFileName(filePath)}...`);
      const jsonText = await this.ctx.bridge.readProjectFile(filePath);
      const data = parseAndValidateProjectFile(jsonText);

      // 1. 清空现有内核与前端工作区
      await this.hooks.clearAllPeriodsAndWorkspace();
      this.ctx.projectName = data.projectName;
      this.ctx.projectFilePath = filePath;
      this.ctx.displaySettings = data.displaySettings;
      this.hooks.applyDisplaySettingsToUi();

      // 2. 按原导入顺序重建全部测绘期数，并构建旧槽位 -> 新槽位重映射表
      const slotRemap = new Map<SlotId, SlotId>();
      const failedFiles: string[] = [];

      for (let i = 0; i < data.periods.length; ++i) {
        const entry = data.periods[i];
        this.ctx.setStatus(
          `正在恢复工程数据 [${i + 1}/${data.periods.length}]: ${entry.name}...`
        );
        try {
          const newSlot = await this.hooks.importSavedPeriodEntry(entry);
          slotRemap.set(entry.savedSlot, newSlot);
        } catch (err) {
          failedFiles.push(`${entry.name} (${entry.filePath})`);
          this.ctx.reportError('PROJECT_IO', `恢复期数 [${entry.name}] 失败（已跳过继续加载）`, err, {
            filePath: entry.filePath,
          });
        }
      }

      const remapSlot = (oldSlot: SlotId | null): SlotId | null => {
        if (oldSlot === null) return null;
        if (slotRemap.has(oldSlot)) return slotRemap.get(oldSlot)!;
        return this.ctx.periods.length > 0 ? this.ctx.periods[0].slot : null;
      };

      // 3. 恢复槽位绑定（编辑目标期、算量对比两期、放坡基准期、CAD 采样期）
      this.ctx.activeEditSlot = remapSlot(data.bindings.activeEditSlot);
      this.ctx.viewport.setActiveInteractionSlot(this.ctx.activeEditSlot);
      this.ctx.selectedCadTinSlot = remapSlot(data.bindings.selectedCadTinSlot);
      this.ctx.selectedEwBaseSlot = remapSlot(data.bindings.selectedEwBaseSlot);
      this.ctx.selectedEwTargetSlot =
        remapSlot(data.bindings.selectedEwTargetSlot) ??
        (this.ctx.periods.length > 1 ? this.ctx.periods[1].slot : this.ctx.selectedEwBaseSlot);
      this.ctx.selectedGradingBaseSlot = remapSlot(data.bindings.selectedGradingBaseSlot);

      // 4. 恢复全部 CAD 矢量实体及 ROI / 放坡轮廓绑定
      this.hooks.restoreCadEntities(data.cadEntities, data.cadDrawConfig);
      const cadIdSet = new Set(data.cadEntities.map((e) => e.id));
      this.ctx.activeRoiEntityId =
        data.bindings.activeRoiEntityId && cadIdSet.has(data.bindings.activeRoiEntityId)
          ? data.bindings.activeRoiEntityId
          : null;
      this.ctx.activeGradingEntityId =
        data.bindings.activeGradingEntityId && cadIdSet.has(data.bindings.activeGradingEntityId)
          ? data.bindings.activeGradingEntityId
          : null;

      // 5. 恢复放坡配置与历史土方算量方案报告
      this.hooks.applyGradingConfig(data.gradingConfig);
      this.ctx.earthworkTasks.length = 0;
      for (const t of data.earthworkTasks) {
        this.ctx.earthworkTasks.push({
          ...t,
          baseSlot: remapSlot(t.baseSlot) ?? t.baseSlot,
          targetSlot: remapSlot(t.targetSlot) ?? t.targetSlot,
        });
      }
      this.ctx.nextEarthworkTaskSeq = this.ctx.earthworkTasks.length + 1;

      // 6. 刷新包围盒、相机居中、资源树与属性检查器
      const bounds = this.ctx.recomputeGlobalBounds();
      if (bounds) {
        this.ctx.viewport.focusOnLocalBounds(bounds.min, bounds.max);
      }
      this.ctx.syncAllPeriodSelectors();
      this.ctx.clearProjectDirty();
      this.ctx.setInspectorTarget({ kind: 'overview' });
      await this.hooks.refreshUndoRedoButtons();

      if (failedFiles.length > 0) {
        this.ctx.setStatus(
          `工程 [${data.projectName}] 已打开，但有 ${failedFiles.length} 个外部源文件未找到（详见控制台日志）`
        );
      } else {
        this.ctx.setStatus(
          `工程 [${data.projectName}] 加载完成: ${this.ctx.periods.length} 期数据、${data.cadEntities.length} 个 CAD 对象、${this.ctx.earthworkTasks.length} 份算量报告`
        );
      }
    } catch (err) {
      this.ctx.reportError('PROJECT_IO', '打开工程文件失败', err, { filePath });
    } finally {
      this.isProjectBusy = false;
    }
  }

  private buildProjectSnapshot(): GeoProjectFileData {
    const cadDrawConfig = this.hooks.getCadDrawConfig();
    return {
      schemaVersion: GEOPROJ_SCHEMA_VERSION,
      appVersion: GEOPROJ_APP_VERSION,
      projectName: this.ctx.projectName,
      savedAt: new Date().toISOString(),
      masterRtcOrigin: this.ctx.masterRtcOrigin ? [...this.ctx.masterRtcOrigin] : null,
      periods: this.ctx.periods.map((p) => ({
        savedSlot: p.slot,
        name: p.name,
        filePath: p.filePath,
        sourceFormat: p.sourceFormat,
        colorHex: p.colorHex,
        showPointCloud: p.showPointCloud,
        showTin: p.showTin,
        tinOpacity: p.tinOpacity,
        decimationStep: p.decimationStep,
        maxEdgeLength: p.maxEdgeLength,
      })),
      cadEntities: this.hooks.getCadEntitiesSnapshot(),
      cadDrawConfig,
      bindings: {
        activeEditSlot: this.ctx.activeEditSlot,
        selectedEwBaseSlot: this.ctx.selectedEwBaseSlot,
        selectedEwTargetSlot: this.ctx.selectedEwTargetSlot,
        selectedGradingBaseSlot: this.ctx.selectedGradingBaseSlot,
        selectedCadTinSlot: this.ctx.selectedCadTinSlot,
        activeRoiEntityId: this.ctx.activeRoiEntityId,
        activeGradingEntityId: this.ctx.activeGradingEntityId,
      },
      gradingConfig: this.hooks.getGradingConfigSnapshot(),
      earthworkTasks: this.ctx.earthworkTasks.map((t) => ({ ...t })),
      displaySettings: { ...this.ctx.displaySettings },
    };
  }
}

