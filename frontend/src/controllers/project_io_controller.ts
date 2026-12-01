/**
 * @file project_io_controller.ts
 * @brief 企业级 `.geoproj` 工程文件生命周期管理（新建 / 打开 / 原子防损保存 / 另存为 / 容错恢复引擎 v3.1.0）
 *
 * 第二阶段核心持久化升级与健壮性保障：
 *   1. 【全量配置与台账无损序列化（`.geoproj` Schema v1.1，100% 向下兼容 v1.0）】：
 *      - 在保留多期测绘数据、CAD 矢量实体、多级放坡配置与视口显示参数的基础上，完整纳管
 *        方格网法配置 (`gridEarthworkConfig`)、横断面法配置 (`sectionEarthworkConfig`)、
 *        零填挖平衡标高配置 (`balanceElevationConfig`)、横断面中心线绑定 (`activeAlignmentEntityId`)
 *        以及全部五类土方算量归档方案报告 (`earthworkTasks`)；
 *   2. 【原子防损写盘与跨工程零状态残留】：
 *      - 保存时委托 Tauri 原生 `cmd_save_project_file`（写 `.tmp` → `sync_all()` 刷盘 → `.bak` 备份替换），
 *        彻底杜绝意外断电导致工程文件损坏；
 *      - 新建与打开工程前统一调用 `ctx.clearEarthworkAnalysisCaches()` 与 `clearAllPeriodsAndWorkspace()`，
 *        彻底释放旧工程的方格网明细缓存、横断面三维折线缓存、平衡参考平面及显存瓦片；
 *   3. 【绑定先置恢复，杜绝打开工程后徽标与视口高亮脱节】：
 *      - 恢复 `activeRoiEntityId`、`activeAlignmentEntityId` 与 `activeGradingEntityId` 之后再调用
 *        `restoreCadEntities(...)`，确保三维视口立即以正确工程角色色（ROI 青色、中心线翡翠绿、
 *        放坡轮廓橙色）渲染并同步刷新右侧算量/放坡绑定状态栏。
 */

import { CadElevationMode, CadPolylineEntity } from '../cad/cad_types';
import { SlotId } from '../types/geo_protocol';
import {
  GEOPROJ_APP_VERSION,
  GEOPROJ_SCHEMA_VERSION,
  GeoProjectFileData,
  SavedBalanceElevationConfig,
  SavedGradingConfig,
  SavedGridEarthworkConfig,
  SavedPeriodEntry,
  SavedSectionEarthworkConfig,
  createDefaultBalanceElevationConfig,
  createDefaultDisplaySettings,
  createDefaultGradingConfig,
  createDefaultGridEarthworkConfig,
  createDefaultSectionEarthworkConfig,
  parseAndValidateProjectFile,
} from '../types/project_schema';
import { AppSharedContext, extractShortFileName, stripFileExtension } from './app_state';

/**
 * 工程持久化控制器与各业务子控制器之间的解耦回调契约
 */
export interface ProjectIoHooks {
  getCadEntitiesSnapshot: () => CadPolylineEntity[];
  getCadDrawConfig: () => { elevationMode: CadElevationMode; uniformGlobalZ: number };
  restoreCadEntities: (
    entities: CadPolylineEntity[],
    drawConfig: { elevationMode: CadElevationMode; uniformGlobalZ: number }
  ) => void;
  getGradingConfigSnapshot: () => SavedGradingConfig;
  applyGradingConfig: (cfg: SavedGradingConfig) => void;
  getGridEarthworkConfigSnapshot: () => SavedGridEarthworkConfig;
  applyGridEarthworkConfig: (cfg: SavedGridEarthworkConfig) => void;
  getSectionEarthworkConfigSnapshot: () => SavedSectionEarthworkConfig;
  applySectionEarthworkConfig: (cfg: SavedSectionEarthworkConfig) => void;
  getBalanceElevationConfigSnapshot: () => SavedBalanceElevationConfig;
  applyBalanceElevationConfig: (cfg: SavedBalanceElevationConfig) => void;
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

    // 支持工业标准快捷键：Ctrl+S 保存工程，Ctrl+Shift+S 另存为工程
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
   * 新建空白土方工程（自动保护未保存改动，彻底清理内核、算量缓存与三维叠加层）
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
      this.ctx.clearEarthworkAnalysisCaches();

      this.ctx.projectName = '未命名土方工程';
      this.ctx.projectFilePath = null;
      this.ctx.earthworkTasks.length = 0;
      this.ctx.nextEarthworkTaskSeq = 1;
      this.ctx.activeEarthworkSubMode = 'tin';
      this.ctx.displaySettings = createDefaultDisplaySettings();

      // 复位放坡及第二阶段三大算量面板配置为行业标准默认值
      this.hooks.applyGradingConfig(createDefaultGradingConfig());
      this.hooks.applyGridEarthworkConfig(createDefaultGridEarthworkConfig());
      this.hooks.applySectionEarthworkConfig(createDefaultSectionEarthworkConfig());
      this.hooks.applyBalanceElevationConfig(createDefaultBalanceElevationConfig());
      this.hooks.applyDisplaySettingsToUi();

      this.resetEarthworkDetailTablesUi();
      this.ctx.clearProjectDirty();
      this.ctx.setInspectorTarget({ kind: 'overview' });
      this.ctx.setStatus('已新建空白土方工程，请点击“导入 .dat / .sjw”开始第一步作业');
    } catch (err) {
      this.ctx.reportError('PROJECT_IO', '新建工程失败', err);
    } finally {
      this.isProjectBusy = false;
    }
  }

  /**
   * 保存或另存为 `.geoproj` 工程文件（原生层原子防损写入）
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
        `工程已保存: ${shortName} (${(bytes / 1024).toFixed(1)} KB, 包含 ${payload.periods.length} 期数据、${payload.cadEntities.length} 个矢量对象与 ${payload.earthworkTasks.length} 份算量报告)`
      );
    } catch (err) {
      this.ctx.reportError('PROJECT_IO', '保存工程文件失败', err, { targetPath });
    } finally {
      this.isProjectBusy = false;
    }
  }

  /**
   * 打开 `.geoproj` 工程文件并完整恢复多期曲面、CAD 矢量、四大算量配置、放坡参数与视口状态
   */
  public async handleOpenProject(): Promise<void> {
    if (this.isProjectBusy) return;
    if (this.ctx.isProjectDirty) {
      const ok = window.confirm(
        '当前工程尚有未保存的更改，打开其他工程将覆盖当前工作区，是否继续？'
      );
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

      // 1. 彻底清空现有内核数据、算量明细缓存与三维视口叠加层
      await this.hooks.clearAllPeriodsAndWorkspace();
      this.ctx.clearEarthworkAnalysisCaches();
      this.resetEarthworkDetailTablesUi();

      this.ctx.projectName = data.projectName;
      this.ctx.projectFilePath = filePath;
      this.ctx.displaySettings = data.displaySettings;
      this.hooks.applyDisplaySettingsToUi();

      // 2. 按原导入顺序重建全部测绘期数，并构建旧槽位 -> 新槽位重映射表（缺文件降级不中断）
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
          this.ctx.reportError(
            'PROJECT_IO',
            `恢复期数 [${entry.name}] 失败（已跳过继续加载其余工程内容）`,
            err,
            { filePath: entry.filePath }
          );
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

      // 4. 先恢复 ROI / 中心线 / 放坡轮廓绑定 ID，再恢复 CAD 矢量，确保首帧着色与徽标一次到位
      const cadIdSet = new Set(data.cadEntities.map((e) => e.id));
      this.ctx.activeRoiEntityId =
        data.bindings.activeRoiEntityId && cadIdSet.has(data.bindings.activeRoiEntityId)
          ? data.bindings.activeRoiEntityId
          : null;
      this.ctx.activeAlignmentEntityId =
        data.bindings.activeAlignmentEntityId &&
        cadIdSet.has(data.bindings.activeAlignmentEntityId)
          ? data.bindings.activeAlignmentEntityId
          : null;
      this.ctx.activeGradingEntityId =
        data.bindings.activeGradingEntityId && cadIdSet.has(data.bindings.activeGradingEntityId)
          ? data.bindings.activeGradingEntityId
          : null;
      this.hooks.restoreCadEntities(data.cadEntities, data.cadDrawConfig);

      // 5. 恢复多级放坡配置与第二阶段三大算量配置
      this.hooks.applyGradingConfig(data.gradingConfig);
      this.hooks.applyGridEarthworkConfig(data.gridEarthworkConfig);
      this.hooks.applySectionEarthworkConfig(data.sectionEarthworkConfig);
      this.hooks.applyBalanceElevationConfig(data.balanceElevationConfig);

      // 6. 恢复历史土方算量方案台账（重映射槽位引用）
      this.ctx.earthworkTasks.length = 0;
      for (const t of data.earthworkTasks) {
        this.ctx.earthworkTasks.push({
          ...t,
          baseSlot: remapSlot(t.baseSlot) ?? t.baseSlot,
          targetSlot: remapSlot(t.targetSlot) ?? t.targetSlot,
        });
      }
      this.ctx.nextEarthworkTaskSeq = this.ctx.earthworkTasks.length + 1;

      // 7. 刷新包围盒、相机居中、资源树与属性检查器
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

  /**
   * 构造完整符合 `.geoproj` v1.1 规范的工程数据快照
   */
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
        activeAlignmentEntityId: this.ctx.activeAlignmentEntityId,
      },
      gradingConfig: this.hooks.getGradingConfigSnapshot(),
      gridEarthworkConfig: this.hooks.getGridEarthworkConfigSnapshot(),
      sectionEarthworkConfig: this.hooks.getSectionEarthworkConfigSnapshot(),
      balanceElevationConfig: this.hooks.getBalanceElevationConfigSnapshot(),
      earthworkTasks: this.ctx.earthworkTasks.map((t) => ({ ...t })),
      displaySettings: { ...this.ctx.displaySettings },
    };
  }

  /**
   * 清空方格网逐格明细表、横断面逐桩号明细表及平衡标高回填按钮状态
   */
  private resetEarthworkDetailTablesUi(): void {
    const gridTbody = document.getElementById('tbody-grid-cells');
    if (gridTbody) gridTbody.innerHTML = '';
    const gridNote = document.getElementById('lbl-grid-table-note');
    if (gridNote) gridNote.textContent = '暂无逐格明细（点击“执行方格网算量”生成）';

    const secTbody = document.getElementById('tbody-section-stations');
    if (secTbody) secTbody.innerHTML = '';

    const btnGrad = document.getElementById(
      'btn-apply-balance-to-grading'
    ) as HTMLButtonElement | null;
    const btnGrid = document.getElementById(
      'btn-apply-balance-to-grid'
    ) as HTMLButtonElement | null;
    if (btnGrad) btnGrad.disabled = true;
    if (btnGrid) btnGrid.disabled = true;
  }
}

