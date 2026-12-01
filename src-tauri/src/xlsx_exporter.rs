//! GeoStudio 3D 原生标准 OOXML `.xlsx` 审计级土方工程计算书生成引擎 (v3.2.1)
//!
//! 企业级工程特性与健壮性设计：
//!   1. 【零外部依赖纯 Rust 原生 OOXML 封装】：
//!      - 不依赖任何易受离线网络或版本冲突影响的第三方 Excel/ZIP Crate，直接基于 Rust 标准库
//!        严格按照 ECMA-376 Open Packaging Conventions (OPC) 与 PKWARE ZIP 规范（带精确 IEEE 802.3
//!        CRC-32 校验和与标准 DOS 时间戳）生成标准 `.xlsx` 工作簿；
//!      - 严格遵守 Microsoft Excel 2007~365（含 32 位/64 位）、WPS 表格与 LibreOffice Calc
//!        的样式表、保留填充槽位（`none` / `gray125`）、控制字符净化与单元格类型规范，打开零报错、零修复弹窗；
//!      - 静态 XML 模板统一采用三重井号原始字符串定界符 `r###"..."###`，彻底杜绝 Excel 数字格式串
//!        `#,##0.00` 中的 `"#` 触发原始字符串提前闭合。
//!   2. 【多工作表审计级土方计算书结构】：
//!      - 工作表 1《`1_工程概况与土方汇总`》：工程名称、导出时间、统一主 RTC 坐标原点、多期测绘数据与
//!        三角网台账、全部已归档土方算量方案对比总表（三棱柱 / 微分 / 方格网 / 横断面 / 平衡标高）；
//!      - 工作表 2《`2_方格网逐格明细`》（存在方格网算量成果时自动生成）：无截断全量导出全部有效方格，
//!        含行列编号、标准/残缺标记、格心大地坐标 (E, N)、四角点原地面高程/设计高程/施工高差及单格
//!        挖填方量与面积，末尾自带可交互复核的 Excel `SUM(...)` 审计汇总公式与预计算缓存值；
//!      - 工作表 3《`3_横断面逐桩号明细`》（存在横断面算量成果时自动生成）：无截断全量导出按里程升序排列的
//!        逐桩号明细（标准 `K0+020.00` 桩号、里程、桩距、中桩大地坐标与原/设高程、有效断面宽度、挖填面积、
//!        分段挖填方量及累计挖填方量），末尾自带 `SUM(...)` 审计公式；
//!      - 工作表 4《`4_实时剖面核验数据`》（存在实时剖面对比成果时自动生成）：逐采样点导出里程、大地坐标 (E, N)、
//!        各期实测/设计大地高程及首两期高差，便于甲方或监理在 Excel 中直接绘制二次核验折线图。
//!   3. 【企业级原子防损落盘与安全边界防护】：
//!      - 先写入同目录 `.tmp` 临时文件并调用 `sync_all()` 强制落盘，再通过 `.bak` 备份回滚保护原子替换
//!        目标 `.xlsx`，防止文件被 Excel 独占打开或中途断电造成原有计算书损毁；
//!      - 严格防御 Excel 1,048,576 行上限、非有限浮点 (`NaN`/`Inf`) 污染与非法 XML 1.0 控制字符。

use crate::kernel_ffi::{GeoGridCellDetail, GeoSectionStationSummary};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Excel 单个工作表允许的最大数据行安全上限（预留表头与汇总行，避免突破 1,048,576 行硬上限）
const EXCEL_MAX_DATA_ROWS: usize = 1_048_500;

// ==============================================================================
// 一、外部调用入参与导出统计 DTO（与前端 TypeScript 契约严格对齐）
// ==============================================================================

/// 单个测绘期数摘要（用于写入工作表 1 的测绘数据台账）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelPeriodSummaryDto {
    pub name: String,
    pub source_format: String,
    pub file_name: String,
    pub valid_points: u64,
    pub triangle_count: u64,
    pub min_global_z: f64,
    pub max_global_z: f64,
}

/// 单个归档土方算量方案摘要（用于写入工作表 1 的算量汇总对比总表）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelEarthworkTaskDto {
    pub name: String,
    pub method_label: String,
    pub base_name: String,
    pub target_name: String,
    pub roi_name: String,
    pub cut_volume_m3: f64,
    pub fill_volume_m3: f64,
    pub net_volume_m3: f64,
    pub area_m2: f64,
    #[serde(default)]
    pub params_note: String,
    #[serde(default)]
    pub created_at_text: String,
}

/// 实时剖面核验单期高程列 DTO（用于写入工作表 4）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelProfileSeriesDto {
    pub name: String,
    pub global_z: Vec<Option<f64>>,
}

/// 实时剖面核验完整表 DTO（可选）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelProfileSheetDto {
    pub total_length_m: f64,
    pub distances_m: Vec<f64>,
    pub plan_easting: Vec<f64>,
    pub plan_northing: Vec<f64>,
    pub series: Vec<ExcelProfileSeriesDto>,
}

/// 前端发起 `.xlsx` 审计级土方计算书导出时的顶层输入载荷
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelExportRequestDto {
    pub project_name: String,
    #[serde(default)]
    pub master_rtc_origin: [f64; 3],
    #[serde(default)]
    pub rtc_initialized: bool,
    #[serde(default)]
    pub periods: Vec<ExcelPeriodSummaryDto>,
    #[serde(default)]
    pub tasks: Vec<ExcelEarthworkTaskDto>,
    #[serde(default = "default_true")]
    pub include_grid_sheet: bool,
    #[serde(default = "default_true")]
    pub include_section_sheet: bool,
    #[serde(default)]
    pub profile_sheet: Option<ExcelProfileSheetDto>,
}

fn default_true() -> bool {
    true
}

/// `.xlsx` 导出成果统计摘要
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelExportSummaryDto {
    pub sheet_count: u32,
    pub grid_rows_written: u32,
    pub section_rows_written: u32,
    pub profile_rows_written: u32,
    pub bytes_written: u64,
    pub elapsed_seconds: f64,
}

// ==============================================================================
// 二、零依赖纯 Rust ZIP (STORED + 精确 IEEE 802.3 CRC-32) 归档打包器
// ==============================================================================

struct ZipEntryRecord {
    name: String,
    crc32: u32,
    size: u32,
    local_header_offset: u32,
}

struct PureZipWriter {
    buffer: Vec<u8>,
    entries: Vec<ZipEntryRecord>,
    dos_time: u16,
    dos_date: u16,
}

impl PureZipWriter {
    fn new() -> Self {
        let (dos_time, dos_date) = current_dos_datetime();
        Self {
            buffer: Vec::with_capacity(256 * 1024),
            entries: Vec::with_capacity(16),
            dos_time,
            dos_date,
        }
    }

    fn add_file(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        let size_u32 = u32::try_from(data.len())
            .map_err(|_| format!("工作表 {} 体积超过单文件 4GB ZIP32 安全上限", name))?;
        let offset_u32 = u32::try_from(self.buffer.len()).map_err(|_| {
            "Excel 工作簿总体积超过 4GB ZIP32 安全上限，请缩小算量网格密度".to_string()
        })?;
        let name_bytes = name.as_bytes();
        let name_len = u16::try_from(name_bytes.len())
            .map_err(|_| format!("内部路径名称过长: {}", name))?;

        let crc = compute_crc32(data);

        // 写入 Local File Header（固定 30 字节 + UTF-8 文件名）
        self.buffer.extend_from_slice(&0x0403_4B50u32.to_le_bytes()); // 本地文件头签名
        self.buffer.extend_from_slice(&20u16.to_le_bytes()); // 解压所需最低版本 2.0
        self.buffer.extend_from_slice(&0x0800u16.to_le_bytes()); // 通用位标志：Bit11 UTF-8 路径
        self.buffer.extend_from_slice(&0u16.to_le_bytes()); // 压缩方式 0 = STORED（全平台零依赖兼容）
        self.buffer.extend_from_slice(&self.dos_time.to_le_bytes());
        self.buffer.extend_from_slice(&self.dos_date.to_le_bytes());
        self.buffer.extend_from_slice(&crc.to_le_bytes());
        self.buffer.extend_from_slice(&size_u32.to_le_bytes());
        self.buffer.extend_from_slice(&size_u32.to_le_bytes());
        self.buffer.extend_from_slice(&name_len.to_le_bytes());
        self.buffer.extend_from_slice(&0u16.to_le_bytes()); // Extra field length
        self.buffer.extend_from_slice(name_bytes);
        self.buffer.extend_from_slice(data);

        self.entries.push(ZipEntryRecord {
            name: name.to_string(),
            crc32: crc,
            size: size_u32,
            local_header_offset: offset_u32,
        });
        Ok(())
    }

    fn finish(mut self) -> Result<Vec<u8>, String> {
        let cd_offset = u32::try_from(self.buffer.len())
            .map_err(|_| "Excel 工作簿中央目录偏移超过 ZIP32 上限".to_string())?;

        // 写入 Central Directory Headers
        for e in &self.entries {
            let name_bytes = e.name.as_bytes();
            let name_len = name_bytes.len() as u16;
            self.buffer.extend_from_slice(&0x0201_4B50u32.to_le_bytes()); // 中央目录签名
            self.buffer.extend_from_slice(&20u16.to_le_bytes()); // 创建版本
            self.buffer.extend_from_slice(&20u16.to_le_bytes()); // 解压版本
            self.buffer.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 标志
            self.buffer.extend_from_slice(&0u16.to_le_bytes()); // STORED
            self.buffer.extend_from_slice(&self.dos_time.to_le_bytes());
            self.buffer.extend_from_slice(&self.dos_date.to_le_bytes());
            self.buffer.extend_from_slice(&e.crc32.to_le_bytes());
            self.buffer.extend_from_slice(&e.size.to_le_bytes());
            self.buffer.extend_from_slice(&e.size.to_le_bytes());
            self.buffer.extend_from_slice(&name_len.to_le_bytes());
            self.buffer.extend_from_slice(&0u16.to_le_bytes()); // Extra len
            self.buffer.extend_from_slice(&0u16.to_le_bytes()); // Comment len
            self.buffer.extend_from_slice(&0u16.to_le_bytes()); // Disk number start
            self.buffer.extend_from_slice(&0u16.to_le_bytes()); // Internal attrs
            self.buffer.extend_from_slice(&0u32.to_le_bytes()); // External attrs
            self.buffer
                .extend_from_slice(&e.local_header_offset.to_le_bytes());
            self.buffer.extend_from_slice(name_bytes);
        }

        let cd_size = u32::try_from(self.buffer.len() - (cd_offset as usize))
            .map_err(|_| "Excel 中央目录尺寸溢出".to_string())?;
        let entry_count = u16::try_from(self.entries.len())
            .map_err(|_| "Excel 工作簿内部条目数超限".to_string())?;

        // 写入 End of Central Directory Record (EOCD, 固定 22 字节)
        self.buffer.extend_from_slice(&0x0605_4B50u32.to_le_bytes());
        self.buffer.extend_from_slice(&0u16.to_le_bytes()); // Disk number
        self.buffer.extend_from_slice(&0u16.to_le_bytes()); // Start disk
        self.buffer.extend_from_slice(&entry_count.to_le_bytes());
        self.buffer.extend_from_slice(&entry_count.to_le_bytes());
        self.buffer.extend_from_slice(&cd_size.to_le_bytes());
        self.buffer.extend_from_slice(&cd_offset.to_le_bytes());
        self.buffer.extend_from_slice(&0u16.to_le_bytes()); // Comment len

        Ok(self.buffer)
    }
}

/// 标准 IEEE 802.3 CRC-32（多项式 0xEDB88320）快速查表实现
fn compute_crc32(data: &[u8]) -> u32 {
    static CRC_TABLE: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
    let table = CRC_TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for i in 0..256u32 {
            let mut c = i;
            for _ in 0..8 {
                if (c & 1) != 0 {
                    c = 0xEDB8_8320u32 ^ (c >> 1);
                } else {
                    c >>= 1;
                }
            }
            t[i as usize] = c;
        }
        t
    });

    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        let idx = ((crc ^ (b as u32)) & 0xFF) as usize;
        crc = table[idx] ^ (crc >> 8);
    }
    !crc
}

/// 获取当前 UTC 日历年月日时分秒（不依赖外部时间库）
fn current_calendar_ymd_hms() -> (i32, u32, u32, u32, u32, u32) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = (secs / 86400) as i64;
    let day_secs = secs % 86400;
    let hour = (day_secs / 3600) as u32;
    let minute = ((day_secs % 3600) / 60) as u32;
    let second = (day_secs % 60) as u32;

    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = (if m <= 2 { y + 1 } else { y }) as i32;
    (year, m, d, hour, minute, second)
}

fn current_dos_datetime() -> (u16, u16) {
    let (y, m, d, hh, mm, ss) = current_calendar_ymd_hms();
    let dos_year = (y - 1980).clamp(0, 127) as u16;
    let dos_date = (dos_year << 9) | ((m as u16) << 5) | (d as u16);
    let dos_time = ((hh as u16) << 11) | ((mm as u16) << 5) | ((ss as u16) / 2);
    (dos_time, dos_date)
}

fn current_iso_timestamp() -> String {
    let (y, m, d, hh, mm, ss) = current_calendar_ymd_hms();
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", y, m, d, hh, mm, ss)
}

fn current_display_timestamp() -> String {
    let (y, m, d, hh, mm, ss) = current_calendar_ymd_hms();
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02} (UTC)", y, m, d, hh, mm, ss)
}

// ==============================================================================
// 三、OOXML SpreadsheetML 安全构造工具与样式索引常量
// ==============================================================================

mod style {
    pub const TITLE_BANNER: u32 = 1; // 深蓝白字 14pt 居中标题通栏
    pub const SECTION_HDR: u32 = 2; // 浅蓝深字 11pt 章节副标题
    pub const TABLE_HDR: u32 = 3; // 钢蓝白字 10pt 表头（自动换行）
    pub const TEXT_LEFT: u32 = 4; // 正文左对齐带细边框
    pub const TEXT_CENTER: u32 = 5; // 正文居中带细边框
    pub const NUM_DEC2: u32 = 6; // 两位小数千分位 (#,##0.00)
    pub const NUM_DEC3: u32 = 7; // 三位小数千分位 (#,##0.000)
    pub const NUM_INT: u32 = 8; // 整数千分位 (#,##0)
    pub const TOTAL_TEXT: u32 = 9; // 汇总行粗体居中浅底
    pub const TOTAL_DEC2: u32 = 10; // 汇总行粗体两位小数
    pub const CUT_DEC2: u32 = 11; // 挖方深红高亮两位小数
    pub const FILL_DEC2: u32 = 12; // 填方深蓝高亮两位小数
}

/// 将 0-based 列号转换为 Excel 列字母（0 -> "A", 25 -> "Z", 26 -> "AA"）
fn col_letter(col_zero_based: usize) -> String {
    let mut n = col_zero_based + 1;
    let mut chars = Vec::new();
    while n > 0 {
        let rem = (n - 1) % 26;
        chars.push((b'A' + (rem as u8)) as char);
        n = (n - 1) / 26;
    }
    chars.reverse();
    chars.into_iter().collect()
}

/// XML 1.0 严格文本转义并剔除会导致 Excel 弹出修复提示的非法低位控制字符
fn escape_xml_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for ch in raw.chars() {
        let code = ch as u32;
        if code < 0x20 && ch != '\t' && ch != '\n' && ch != '\r' {
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// 净化 Excel 工作表标签名（禁用 `: \ / ? * [ ]` 并截断至 31 字符以内）
fn sanitize_sheet_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|&c| !matches!(c, ':' | '\\' | '/' | '?' | '*' | '[' | ']'))
        .take(31)
        .collect();
    let trimmed = cleaned.trim().trim_matches('\'');
    if trimmed.is_empty() {
        "Sheet".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 格式化国内工程标准桩号文本（如 125.5 -> "K0+125.50"）
fn format_station_mileage(mileage_m: f64) -> String {
    if !mileage_m.is_finite() {
        return "K0+000.00".to_string();
    }
    let sign = if mileage_m < 0.0 { "-" } else { "" };
    let abs_m = mileage_m.abs();
    let km = (abs_m / 1000.0).floor() as i64;
    let rem = abs_m - (km as f64) * 1000.0;
    format!("{}K{}+{:06.2}", sign, km, rem)
}

/// 高性能流式工作表 XML 构建器（预分配缓冲，减少高频堆分配）
struct SheetXmlBuilder {
    name: String,
    col_widths: Vec<f64>,
    freeze_rows: u32,
    merges: Vec<String>,
    body: String,
    current_row: u32,
    max_col_count: usize,
}

impl SheetXmlBuilder {
    fn new(name: &str, col_widths: Vec<f64>, freeze_rows: u32, est_bytes: usize) -> Self {
        let max_col = col_widths.len().max(1);
        Self {
            name: sanitize_sheet_name(name),
            col_widths,
            freeze_rows,
            merges: Vec::new(),
            body: String::with_capacity(est_bytes),
            current_row: 0,
            max_col_count: max_col,
        }
    }

    fn begin_row(&mut self, height_pt: Option<f64>) -> u32 {
        self.current_row += 1;
        if let Some(h) = height_pt {
            self.body.push_str(&format!(
                "<row r=\"{}\" ht=\"{:.1}\" customHeight=\"1\">",
                self.current_row, h
            ));
        } else {
            self.body
                .push_str(&format!("<row r=\"{}\">", self.current_row));
        }
        self.current_row
    }

    fn end_row(&mut self) {
        self.body.push_str("</row>");
    }

    fn cell_text(&mut self, col_idx: usize, text: &str, style_id: u32) {
        let col = col_letter(col_idx);
        let escaped = escape_xml_text(text);
        let preserve = text.starts_with(' ') || text.ends_with(' ');
        if preserve {
            self.body.push_str(&format!(
                "<c r=\"{}{}\" t=\"inlineStr\" s=\"{}\"><is><t xml:space=\"preserve\">{}</t></is></c>",
                col, self.current_row, style_id, escaped
            ));
        } else {
            self.body.push_str(&format!(
                "<c r=\"{}{}\" t=\"inlineStr\" s=\"{}\"><is><t>{}</t></is></c>",
                col, self.current_row, style_id, escaped
            ));
        }
    }

    fn cell_number(&mut self, col_idx: usize, value: f64, style_id: u32) {
        if !value.is_finite() {
            self.cell_text(col_idx, "---", style::TEXT_CENTER);
            return;
        }
        let col = col_letter(col_idx);
        let clean_val = if value.abs() < 1e-12 { 0.0 } else { value };
        self.body.push_str(&format!(
            "<c r=\"{}{}\" s=\"{}\"><v>{:.6}</v></c>",
            col, self.current_row, style_id, clean_val
        ));
    }

    fn cell_u64(&mut self, col_idx: usize, value: u64, style_id: u32) {
        let col = col_letter(col_idx);
        self.body.push_str(&format!(
            "<c r=\"{}{}\" s=\"{}\"><v>{}</v></c>",
            col, self.current_row, style_id, value
        ));
    }

    /// 写入带实时审计公式与预计算缓存值的单元格（打开 Excel 即显数值且点击可复核公式）
    fn cell_formula_number(
        &mut self,
        col_idx: usize,
        formula: &str,
        cached_val: f64,
        style_id: u32,
    ) {
        let col = col_letter(col_idx);
        let safe_val = if cached_val.is_finite() {
            if cached_val.abs() < 1e-12 {
                0.0
            } else {
                cached_val
            }
        } else {
            0.0
        };
        self.body.push_str(&format!(
            "<c r=\"{}{}\" s=\"{}\"><f>{}</f><v>{:.6}</v></c>",
            col,
            self.current_row,
            style_id,
            escape_xml_text(formula),
            safe_val
        ));
    }

    /// 写入跨全表宽度的通栏标题或章节副标题行（自动补齐整行边框避免合并单元格缺边）
    fn push_merged_banner(&mut self, title: &str, col_span: usize, style_id: u32, height_pt: f64) {
        let span = col_span.max(1);
        let r = self.begin_row(Some(height_pt));
        self.cell_text(0, title, style_id);
        for c in 1..span {
            self.cell_text(c, "", style_id);
        }
        self.end_row();
        if span > 1 {
            self.merges
                .push(format!("A{}:{}{}", r, col_letter(span - 1), r));
        }
    }

    fn push_header_row(&mut self, headers: &[&str]) -> u32 {
        let r = self.begin_row(Some(24.0));
        for (i, h) in headers.iter().enumerate() {
            self.cell_text(i, h, style::TABLE_HDR);
        }
        self.end_row();
        r
    }

    fn push_blank_row(&mut self) {
        self.begin_row(Some(10.0));
        self.end_row();
    }

    fn into_xml(self, is_first_sheet: bool) -> (String, String) {
        let last_col = col_letter(self.max_col_count.saturating_sub(1));
        let last_row = self.current_row.max(1);

        let mut xml = String::with_capacity(self.body.len() + 2048);
        xml.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>");
        xml.push_str("<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">");
        xml.push_str(&format!("<dimension ref=\"A1:{}{}\"/>", last_col, last_row));

        // 视图配置与冻结表头窗格
        xml.push_str("<sheetViews><sheetView ");
        if is_first_sheet {
            xml.push_str("tabSelected=\"1\" ");
        }
        xml.push_str("workbookViewId=\"0\">");
        if self.freeze_rows > 0 {
            xml.push_str(&format!(
                "<pane ySplit=\"{}\" topLeftCell=\"A{}\" activePane=\"bottomLeft\" state=\"frozen\"/>",
                self.freeze_rows,
                self.freeze_rows + 1
            ));
        }
        xml.push_str("</sheetView></sheetViews>");
        xml.push_str("<sheetFormatPr defaultRowHeight=\"19\"/>");

        // 列宽定义
        if !self.col_widths.is_empty() {
            xml.push_str("<cols>");
            for (idx, &w) in self.col_widths.iter().enumerate() {
                let c1 = idx + 1;
                xml.push_str(&format!(
                    "<col min=\"{}\" max=\"{}\" width=\"{:.2}\" customWidth=\"1\"/>",
                    c1,
                    c1,
                    w.clamp(6.0, 60.0)
                ));
            }
            xml.push_str("</cols>");
        }

        xml.push_str("<sheetData>");
        xml.push_str(&self.body);
        xml.push_str("</sheetData>");

        // 合并单元格清单（必须严格位于 </sheetData> 之后）
        if !self.merges.is_empty() {
            xml.push_str(&format!("<mergeCells count=\"{}\">", self.merges.len()));
            for m in &self.merges {
                xml.push_str(&format!("<mergeCell ref=\"{}\"/>", m));
            }
            xml.push_str("</mergeCells>");
        }

        // 页面默认横向适配打印（便于直接打印交付甲方审计）
        xml.push_str("<pageMargins left=\"0.5\" right=\"0.5\" top=\"0.6\" bottom=\"0.6\" header=\"0.3\" footer=\"0.3\"/>");
        xml.push_str("<pageSetup orientation=\"landscape\" fitToWidth=\"1\" fitToHeight=\"0\"/>");
        xml.push_str("</worksheet>");

        (self.name, xml)
    }
}

// ==============================================================================
// 四、四大标准审计级工作表生成器
// ==============================================================================

/// 工作表 1：《1_工程概况与土方汇总》
fn build_overview_sheet(req: &ExcelExportRequestDto) -> (String, String) {
    let widths = vec![18.0, 14.0, 22.0, 22.0, 20.0, 15.0, 15.0, 15.0, 15.0, 26.0, 20.0];
    let mut sh = SheetXmlBuilder::new("1_工程概况与土方汇总", widths, 0, 16 * 1024);

    // 1. 顶部工程计算书通栏标题
    let title = format!("{} — 土方工程计量与审计计算书", req.project_name);
    sh.push_merged_banner(&title, 11, style::TITLE_BANNER, 30.0);

    // 2. 工程基本信息档案块
    sh.push_merged_banner("一、工程基础档案与坐标基准", 11, style::SECTION_HDR, 22.0);
    let rtc_str = if req.rtc_initialized {
        format!(
            "E = {:.3} m,  N = {:.3} m,  H = {:.3} m",
            req.master_rtc_origin[0], req.master_rtc_origin[1], req.master_rtc_origin[2]
        )
    } else {
        "未初始化（尚未导入测绘数据）".to_string()
    };

    let meta_rows: [(&str, String, &str, String); 2] = [
        (
            "工程名称",
            req.project_name.clone(),
            "计算书生成时间",
            current_display_timestamp(),
        ),
        (
            "统一主 RTC 原点",
            rtc_str,
            "导入期数 / 算量方案",
            format!(
                "{} 期测绘数据 / {} 份算量成果",
                req.periods.len(),
                req.tasks.len()
            ),
        ),
    ];
    for (k1, v1, k2, v2) in &meta_rows {
        let r = sh.begin_row(Some(21.0));
        sh.cell_text(0, k1, style::TOTAL_TEXT);
        sh.cell_text(1, v1, style::TEXT_LEFT);
        for c in 2..=4 {
            sh.cell_text(c, "", style::TEXT_LEFT);
        }
        sh.cell_text(5, k2, style::TOTAL_TEXT);
        sh.cell_text(6, v2, style::TEXT_LEFT);
        for c in 7..=10 {
            sh.cell_text(c, "", style::TEXT_LEFT);
        }
        sh.end_row();
        sh.merges.push(format!("B{}:E{}", r, r));
        sh.merges.push(format!("G{}:K{}", r, r));
    }

    sh.push_blank_row();

    // 3. 多期测绘数据与地形三角网台账
    sh.push_merged_banner(
        "二、多期测绘原始数据与地形三角网 (TIN) 台账",
        11,
        style::SECTION_HDR,
        22.0,
    );
    let period_hdr_row = sh.push_header_row(&[
        "期数 / 曲面名称",
        "数据格式",
        "原始测绘文件名",
        "有效测点数",
        "三角网面片数",
        "最低大地高程 (m)",
        "最高大地高程 (m)",
        "高差起伏 (m)",
        "备注",
        "",
        "",
    ]);
    sh.merges
        .push(format!("I{}:K{}", period_hdr_row, period_hdr_row));

    if req.periods.is_empty() {
        sh.push_merged_banner(
            "（当前工程尚未导入测绘地形期数数据）",
            11,
            style::TEXT_CENTER,
            20.0,
        );
    } else {
        let mut total_pts: u64 = 0;
        let mut total_tris: u64 = 0;
        for p in &req.periods {
            total_pts = total_pts.saturating_add(p.valid_points);
            total_tris = total_tris.saturating_add(p.triangle_count);
            let r = sh.begin_row(Some(20.0));
            sh.cell_text(0, &p.name, style::TEXT_LEFT);
            sh.cell_text(1, &p.source_format.to_uppercase(), style::TEXT_CENTER);
            sh.cell_text(2, &p.file_name, style::TEXT_LEFT);
            sh.cell_u64(3, p.valid_points, style::NUM_INT);
            sh.cell_u64(4, p.triangle_count, style::NUM_INT);
            sh.cell_number(5, p.min_global_z, style::NUM_DEC3);
            sh.cell_number(6, p.max_global_z, style::NUM_DEC3);
            sh.cell_number(
                7,
                (p.max_global_z - p.min_global_z).max(0.0),
                style::NUM_DEC3,
            );
            sh.cell_text(8, "已统一归算至主 RTC 坐标系", style::TEXT_LEFT);
            sh.cell_text(9, "", style::TEXT_LEFT);
            sh.cell_text(10, "", style::TEXT_LEFT);
            sh.end_row();
            sh.merges.push(format!("I{}:K{}", r, r));
        }
        let sum_r = sh.begin_row(Some(21.0));
        sh.cell_text(0, "合计", style::TOTAL_TEXT);
        sh.cell_text(1, &format!("{} 期", req.periods.len()), style::TOTAL_TEXT);
        sh.cell_text(2, "---", style::TOTAL_TEXT);
        sh.cell_u64(3, total_pts, style::NUM_INT);
        sh.cell_u64(4, total_tris, style::NUM_INT);
        for c in 5..=10 {
            sh.cell_text(c, "", style::TOTAL_TEXT);
        }
        sh.end_row();
        sh.merges.push(format!("I{}:K{}", sum_r, sum_r));
    }

    sh.push_blank_row();

    // 4. 全部已归档土方算量方案汇总对比总表
    sh.push_merged_banner("三、土方工程量算量方案汇总总表", 11, style::SECTION_HDR, 22.0);
    sh.push_header_row(&[
        "方案名称",
        "算量方法",
        "基准期 (原地面)",
        "对比期 / 目标设计",
        "算量范围 / 路线",
        "总挖方量 (m³)",
        "总填方量 (m³)",
        "净土方量 (m³)",
        "有效面积 (m²)",
        "关键计算参数说明",
        "计算完成时间",
    ]);

    if req.tasks.is_empty() {
        sh.push_merged_banner(
            "（当前尚无已归档的土方算量方案，请在软件中执行任意算量后重新导出）",
            11,
            style::TEXT_CENTER,
            20.0,
        );
    } else {
        for t in &req.tasks {
            sh.begin_row(Some(20.0));
            sh.cell_text(0, &t.name, style::TEXT_LEFT);
            sh.cell_text(1, &t.method_label, style::TEXT_CENTER);
            sh.cell_text(2, &t.base_name, style::TEXT_LEFT);
            sh.cell_text(3, &t.target_name, style::TEXT_LEFT);
            sh.cell_text(4, &t.roi_name, style::TEXT_LEFT);
            sh.cell_number(5, t.cut_volume_m3, style::CUT_DEC2);
            sh.cell_number(6, t.fill_volume_m3, style::FILL_DEC2);
            sh.cell_number(7, t.net_volume_m3, style::NUM_DEC2);
            sh.cell_number(8, t.area_m2, style::NUM_DEC2);
            sh.cell_text(9, &t.params_note, style::TEXT_LEFT);
            sh.cell_text(10, &t.created_at_text, style::TEXT_CENTER);
            sh.end_row();
        }
    }

    sh.into_xml(true)
}

/// 工作表 2：《2_方格网逐格明细》（全量无截断，带四角点大地高程与实时 SUM 审计公式）
fn build_grid_cells_sheet(
    project_name: &str,
    rtc: [f64; 3],
    cells: &[GeoGridCellDetail],
) -> ((String, String), u32) {
    let widths = vec![
        8.0, 10.0, 13.0, 14.0, 14.0, 12.0, 12.0, 11.0, 12.0, 12.0, 11.0, 12.0, 12.0, 11.0, 12.0,
        12.0, 11.0, 14.0, 14.0, 13.0, 13.0,
    ];
    let mut sh = SheetXmlBuilder::new(
        "2_方格网逐格明细",
        widths,
        2,
        cells.len().saturating_mul(620) + 8192,
    );

    let banner = format!(
        "{} — 国标方格网法土方算量逐格审计明细表（共 {} 个有效方格）",
        project_name,
        cells.len()
    );
    sh.push_merged_banner(&banner, 21, style::TITLE_BANNER, 26.0);
    sh.push_header_row(&[
        "序号",
        "方格编号",
        "单元格类型",
        "格心大地E(m)",
        "格心大地N(m)",
        "左下原高H0",
        "左下设高H0'",
        "左下高差ΔH0",
        "右下原高H1",
        "右下设高H1'",
        "右下高差ΔH1",
        "右上原高H2",
        "右上设高H2'",
        "右上高差ΔH2",
        "左上原高H3",
        "左上设高H3'",
        "左上高差ΔH3",
        "挖方量(m³)",
        "填方量(m³)",
        "挖方面积(m²)",
        "填方面积(m²)",
    ]);

    let first_data_row = sh.current_row + 1;
    let max_rows = cells.len().min(EXCEL_MAX_DATA_ROWS);
    let mut sum_cut_v = 0.0f64;
    let mut sum_fill_v = 0.0f64;
    let mut sum_cut_a = 0.0f64;
    let mut sum_fill_a = 0.0f64;

    for (idx, c) in cells.iter().take(max_rows).enumerate() {
        sum_cut_v += c.cut_volume_m3;
        sum_fill_v += c.fill_volume_m3;
        sum_cut_a += c.cut_area_m2;
        sum_fill_a += c.fill_area_m2;

        sh.begin_row(None);
        sh.cell_u64(0, (idx + 1) as u64, style::NUM_INT);
        sh.cell_text(
            1,
            &format!("R{}C{}", c.row + 1, c.col + 1),
            style::TEXT_CENTER,
        );
        sh.cell_text(
            2,
            if c.is_partial_cell {
                "边缘残缺格"
            } else {
                "标准完整格"
            },
            style::TEXT_CENTER,
        );
        sh.cell_number(3, rtc[0] + c.center_local_x, style::NUM_DEC3);
        sh.cell_number(4, rtc[1] + c.center_local_y, style::NUM_DEC3);

        for k in 0..4 {
            let base_col = 5 + k * 3;
            if (c.valid_corner_mask & (1u8 << k)) != 0 {
                sh.cell_number(base_col, rtc[2] + c.orig_z[k], style::NUM_DEC3);
                sh.cell_number(base_col + 1, rtc[2] + c.design_z[k], style::NUM_DEC3);
                let dh_style = if c.delta_z[k] < -1e-6 {
                    style::CUT_DEC2
                } else if c.delta_z[k] > 1e-6 {
                    style::FILL_DEC2
                } else {
                    style::NUM_DEC2
                };
                sh.cell_number(base_col + 2, c.delta_z[k], dh_style);
            } else {
                sh.cell_text(base_col, "---", style::TEXT_CENTER);
                sh.cell_text(base_col + 1, "---", style::TEXT_CENTER);
                sh.cell_text(base_col + 2, "---", style::TEXT_CENTER);
            }
        }

        sh.cell_number(17, c.cut_volume_m3, style::CUT_DEC2);
        sh.cell_number(18, c.fill_volume_m3, style::FILL_DEC2);
        sh.cell_number(19, c.cut_area_m2, style::NUM_DEC2);
        sh.cell_number(20, c.fill_area_m2, style::NUM_DEC2);
        sh.end_row();
    }

    let last_data_row = sh.current_row;
    if last_data_row >= first_data_row {
        sh.begin_row(Some(22.0));
        sh.cell_text(0, "合计", style::TOTAL_TEXT);
        sh.cell_text(1, &format!("{} 格", max_rows), style::TOTAL_TEXT);
        for c in 2..17 {
            sh.cell_text(c, "", style::TOTAL_TEXT);
        }
        sh.cell_formula_number(
            17,
            &format!("SUM(R{}:R{})", first_data_row, last_data_row),
            sum_cut_v,
            style::TOTAL_DEC2,
        );
        sh.cell_formula_number(
            18,
            &format!("SUM(S{}:S{})", first_data_row, last_data_row),
            sum_fill_v,
            style::TOTAL_DEC2,
        );
        sh.cell_formula_number(
            19,
            &format!("SUM(T{}:T{})", first_data_row, last_data_row),
            sum_cut_a,
            style::TOTAL_DEC2,
        );
        sh.cell_formula_number(
            20,
            &format!("SUM(U{}:U{})", first_data_row, last_data_row),
            sum_fill_a,
            style::TOTAL_DEC2,
        );
        sh.end_row();
    }

    (sh.into_xml(false), max_rows as u32)
}

/// 工作表 3：《3_横断面逐桩号明细》（全量无截断，含桩号、桩距、中桩大地高程、累计方量与实时 SUM 公式）
fn build_section_stations_sheet(
    project_name: &str,
    rtc: [f64; 3],
    stations: &[GeoSectionStationSummary],
) -> ((String, String), u32) {
    let widths = vec![
        8.0, 14.0, 12.0, 10.0, 15.0, 15.0, 13.0, 13.0, 12.0, 12.0, 13.0, 13.0, 14.0, 14.0, 15.0,
        15.0,
    ];
    let mut sh = SheetXmlBuilder::new(
        "3_横断面逐桩号明细",
        widths,
        2,
        stations.len().saturating_mul(480) + 8192,
    );

    let banner = format!(
        "{} — 线性工程横断面法逐桩号土石方计算表（共 {} 个断面桩号）",
        project_name,
        stations.len()
    );
    sh.push_merged_banner(&banner, 16, style::TITLE_BANNER, 26.0);
    sh.push_header_row(&[
        "序号",
        "里程桩号",
        "里程数值(m)",
        "桩距L(m)",
        "中桩大地E(m)",
        "中桩大地N(m)",
        "中桩原高H(m)",
        "中桩设高H'(m)",
        "中桩高差ΔH",
        "有效宽度(m)",
        "挖方面积(m²)",
        "填方面积(m²)",
        "分段挖方(m³)",
        "分段填方(m³)",
        "累计挖方(m³)",
        "累计填方(m³)",
    ]);

    let first_data_row = sh.current_row + 1;
    let max_rows = stations.len().min(EXCEL_MAX_DATA_ROWS);
    let mut cum_cut = 0.0f64;
    let mut cum_fill = 0.0f64;
    let mut prev_mileage: Option<f64> = None;

    for (idx, st) in stations.iter().take(max_rows).enumerate() {
        let seg_len = match prev_mileage {
            Some(pm) => (st.mileage_m - pm).max(0.0),
            None => 0.0,
        };
        prev_mileage = Some(st.mileage_m);
        cum_cut += st.segment_cut_volume_m3;
        cum_fill += st.segment_fill_volume_m3;

        sh.begin_row(None);
        sh.cell_u64(0, (idx + 1) as u64, style::NUM_INT);
        sh.cell_text(1, &format_station_mileage(st.mileage_m), style::TEXT_CENTER);
        sh.cell_number(2, st.mileage_m, style::NUM_DEC2);
        sh.cell_number(3, seg_len, style::NUM_DEC2);
        sh.cell_number(4, rtc[0] + st.center_local_pos[0], style::NUM_DEC3);
        sh.cell_number(5, rtc[1] + st.center_local_pos[1], style::NUM_DEC3);

        if st.center_valid {
            let dh = st.center_design_z - st.center_orig_z;
            sh.cell_number(6, rtc[2] + st.center_orig_z, style::NUM_DEC3);
            sh.cell_number(7, rtc[2] + st.center_design_z, style::NUM_DEC3);
            sh.cell_number(
                8,
                dh,
                if dh < -1e-6 {
                    style::CUT_DEC2
                } else if dh > 1e-6 {
                    style::FILL_DEC2
                } else {
                    style::NUM_DEC2
                },
            );
        } else {
            sh.cell_text(6, "---", style::TEXT_CENTER);
            sh.cell_text(7, "---", style::TEXT_CENTER);
            sh.cell_text(8, "---", style::TEXT_CENTER);
        }

        sh.cell_number(9, st.valid_width_m, style::NUM_DEC2);
        sh.cell_number(10, st.cut_area_m2, style::CUT_DEC2);
        sh.cell_number(11, st.fill_area_m2, style::FILL_DEC2);
        sh.cell_number(12, st.segment_cut_volume_m3, style::CUT_DEC2);
        sh.cell_number(13, st.segment_fill_volume_m3, style::FILL_DEC2);
        sh.cell_number(14, cum_cut, style::NUM_DEC2);
        sh.cell_number(15, cum_fill, style::NUM_DEC2);
        sh.end_row();
    }

    let last_data_row = sh.current_row;
    if last_data_row >= first_data_row {
        sh.begin_row(Some(22.0));
        sh.cell_text(0, "合计", style::TOTAL_TEXT);
        sh.cell_text(1, &format!("{} 桩", max_rows), style::TOTAL_TEXT);
        for c in 2..12 {
            sh.cell_text(c, "", style::TOTAL_TEXT);
        }
        sh.cell_formula_number(
            12,
            &format!("SUM(M{}:M{})", first_data_row, last_data_row),
            cum_cut,
            style::TOTAL_DEC2,
        );
        sh.cell_formula_number(
            13,
            &format!("SUM(N{}:N{})", first_data_row, last_data_row),
            cum_fill,
            style::TOTAL_DEC2,
        );
        sh.cell_number(14, cum_cut, style::TOTAL_DEC2);
        sh.cell_number(15, cum_fill, style::TOTAL_DEC2);
        sh.end_row();
    }

    (sh.into_xml(false), max_rows as u32)
}

/// 工作表 4：《4_实时剖面核验数据》（导出多期高程对比采样表及首两期高差列）
fn build_profile_sheet(
    project_name: &str,
    prof: &ExcelProfileSheetDto,
) -> ((String, String), u32) {
    let has_diff = prof.series.len() >= 2;
    let total_cols = 4 + prof.series.len() + if has_diff { 1 } else { 0 };
    let mut widths = vec![8.0, 12.0, 15.0, 15.0];
    for _ in 0..prof.series.len() {
        widths.push(15.0);
    }
    if has_diff {
        widths.push(14.0);
    }

    let row_cnt = prof
        .distances_m
        .len()
        .min(prof.plan_easting.len())
        .min(prof.plan_northing.len())
        .min(EXCEL_MAX_DATA_ROWS);

    let mut sh = SheetXmlBuilder::new(
        "4_实时剖面核验数据",
        widths,
        2,
        row_cnt.saturating_mul(260) + 4096,
    );

    let banner = format!(
        "{} — 多期高程剖面核验明细（剖面全长 {:.2} m, 共 {} 个采样点）",
        project_name, prof.total_length_m, row_cnt
    );
    sh.push_merged_banner(&banner, total_cols, style::TITLE_BANNER, 26.0);

    let mut hdr_owned: Vec<String> = vec![
        "序号".to_string(),
        "剖面里程(m)".to_string(),
        "大地东坐标E(m)".to_string(),
        "大地北坐标N(m)".to_string(),
    ];
    for s in &prof.series {
        hdr_owned.push(format!("{} 高程H(m)", s.name));
    }
    if has_diff {
        hdr_owned.push("首两期高差ΔH(m)".to_string());
    }
    let hdr_refs: Vec<&str> = hdr_owned.iter().map(|s| s.as_str()).collect();
    sh.push_header_row(&hdr_refs);

    for i in 0..row_cnt {
        sh.begin_row(None);
        sh.cell_u64(0, (i + 1) as u64, style::NUM_INT);
        sh.cell_number(1, prof.distances_m[i], style::NUM_DEC2);
        sh.cell_number(2, prof.plan_easting[i], style::NUM_DEC3);
        sh.cell_number(3, prof.plan_northing[i], style::NUM_DEC3);

        for (s_idx, s) in prof.series.iter().enumerate() {
            let val = s.global_z.get(i).copied().flatten();
            if let Some(h) = val {
                sh.cell_number(4 + s_idx, h, style::NUM_DEC3);
            } else {
                sh.cell_text(4 + s_idx, "---", style::TEXT_CENTER);
            }
        }

        if has_diff {
            let z0 = prof.series[0].global_z.get(i).copied().flatten();
            let z1 = prof.series[1].global_z.get(i).copied().flatten();
            let diff_col = 4 + prof.series.len();
            match (z0, z1) {
                (Some(h0), Some(h1)) => {
                    let dh = h1 - h0;
                    sh.cell_number(
                        diff_col,
                        dh,
                        if dh < -1e-6 {
                            style::CUT_DEC2
                        } else if dh > 1e-6 {
                            style::FILL_DEC2
                        } else {
                            style::NUM_DEC2
                        },
                    );
                }
                _ => sh.cell_text(diff_col, "---", style::TEXT_CENTER),
            }
        }

        sh.end_row();
    }

    (sh.into_xml(false), row_cnt as u32)
}

// ==============================================================================
// 五、OOXML 核心元文件生成与原子防损写盘主入口
// ==============================================================================

/// 生成符合 ECMA-376 规范的样式表 XML（采用三重井号原始字符串 `r###"..."###` 彻底免疫 `#,##0.00` 中的 `"#`）
fn build_styles_xml() -> String {
    r###"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="3">
    <numFmt numFmtId="164" formatCode="#,##0.00"/>
    <numFmt numFmtId="165" formatCode="#,##0.000"/>
    <numFmt numFmtId="166" formatCode="#,##0"/>
  </numFmts>
  <fonts count="7">
    <font><sz val="10"/><color rgb="FF1F2937"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="11"/><color rgb="FF1E3A5F"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font>
    <font><b/><sz val="10"/><color rgb="FF111827"/><name val="Microsoft YaHei"/></font>
    <font><sz val="10"/><color rgb="FFB91C1C"/><name val="Microsoft YaHei"/></font>
    <font><sz val="10"/><color rgb="FF1D4ED8"/><name val="Microsoft YaHei"/></font>
  </fonts>
  <fills count="6">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFD9E8F5"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF2B4C7E"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEEF4FA"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFBFCDD9"/></left>
      <right style="thin"><color rgb="FFBFCDD9"/></right>
      <top style="thin"><color rgb="FFBFCDD9"/></top>
      <bottom style="thin"><color rgb="FFBFCDD9"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="13">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="4" fillId="5" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="5" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="164" fontId="6" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>"###
        .to_string()
}

fn build_content_types_xml(sheet_count: usize) -> String {
    let mut s = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
         <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
         <Default Extension=\"xml\" ContentType=\"application/xml\"/>\
         <Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>\
         <Override PartName=\"/xl/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml\"/>\
         <Override PartName=\"/docProps/core.xml\" ContentType=\"application/vnd.openxmlformats-package.core-properties+xml\"/>\
         <Override PartName=\"/docProps/app.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.extended-properties+xml\"/>",
    );
    for i in 1..=sheet_count {
        s.push_str(&format!(
            "<Override PartName=\"/xl/worksheets/sheet{}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>",
            i
        ));
    }
    s.push_str("</Types>");
    s
}

fn build_root_rels_xml() -> String {
    r###"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>"###
        .to_string()
}

fn build_workbook_xml(sheet_names: &[String]) -> String {
    let mut s = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" \
         xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets>",
    );
    for (idx, name) in sheet_names.iter().enumerate() {
        let id = idx + 1;
        s.push_str(&format!(
            "<sheet name=\"{}\" sheetId=\"{}\" r:id=\"rId{}\"/>",
            escape_xml_text(name),
            id,
            id
        ));
    }
    s.push_str("</sheets></workbook>");
    s
}

fn build_workbook_rels_xml(sheet_count: usize) -> String {
    let mut s = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
    );
    for i in 1..=sheet_count {
        s.push_str(&format!(
            "<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{}.xml\"/>",
            i, i
        ));
    }
    s.push_str(&format!(
        "<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/>",
        sheet_count + 1
    ));
    s.push_str("</Relationships>");
    s
}

fn build_core_props_xml(project_name: &str) -> String {
    let iso = current_iso_timestamp();
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\" \
         xmlns:dc=\"http://purl.org/dc/elements/1.1/\" \
         xmlns:dcterms=\"http://purl.org/dc/terms/\" \
         xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">\
         <dc:title>{} 土方工程计算书</dc:title>\
         <dc:creator>GeoStudio 3D v3.2</dc:creator>\
         <cp:lastModifiedBy>GeoStudio 3D v3.2</cp:lastModifiedBy>\
         <dcterms:created xsi:type=\"dcterms:W3CDTF\">{}</dcterms:created>\
         <dcterms:modified xsi:type=\"dcterms:W3CDTF\">{}</dcterms:modified>\
         </cp:coreProperties>",
        escape_xml_text(project_name),
        iso,
        iso
    )
}

fn build_app_props_xml(sheet_names: &[String]) -> String {
    let mut parts = String::new();
    for name in sheet_names {
        parts.push_str(&format!("<vt:lpstr>{}</vt:lpstr>", escape_xml_text(name)));
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\
         <Properties xmlns=\"http://schemas.openxmlformats.org/officeDocument/2006/extended-properties\" \
         xmlns:vt=\"http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes\">\
         <Application>GeoStudio 3D Enterprise</Application>\
         <TitlesOfParts><vt:vector size=\"{}\" baseType=\"lpstr\">{}</vt:vector></TitlesOfParts>\
         </Properties>",
        sheet_names.len(),
        parts
    )
}

/// 原子防损写出 `.xlsx` 文件至磁盘（写 `.tmp` -> `sync_all()` -> `.bak` 回滚保护替换）
fn write_bytes_atomically(file_path: &str, bytes: &[u8]) -> Result<(), String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("Excel 导出失败：目标文件路径为空".to_string());
    }
    let target_path = PathBuf::from(trimmed);
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建 Excel 输出目录失败 ({}): {}", parent.display(), e))?;
        }
    }

    let pid = std::process::id();
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let tmp_path = PathBuf::from(format!("{}.tmp.{}.{}", trimmed, pid, ts_ms));
    let bak_path = PathBuf::from(format!("{}.bak.{}", trimmed, pid));

    {
        let mut f = File::create(&tmp_path)
            .map_err(|e| format!("无法创建临时 Excel 文件 ({}): {}", tmp_path.display(), e))?;
        f.write_all(bytes)
            .map_err(|e| format!("写入临时 Excel 文件失败: {}", e))?;
        f.sync_all()
            .map_err(|e| format!("Excel 文件磁盘刷盘失败: {}", e))?;
    }

    let had_existing = target_path.exists();
    if had_existing {
        let _ = fs::remove_file(&bak_path);
        fs::rename(&target_path, &bak_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!(
                "无法替换目标 Excel 文件（请确认该 .xlsx 文件未被 Excel / WPS 独占打开）: {}",
                e
            )
        })?;
    }

    if let Err(err) = fs::rename(&tmp_path, &target_path) {
        if had_existing {
            let _ = fs::rename(&bak_path, &target_path);
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("原子替换目标 Excel 文件失败: {}", err));
    }

    if had_existing {
        let _ = fs::remove_file(&bak_path);
    }
    Ok(())
}

/// 导出审计级多工作表 `.xlsx` 土方工程计算书主入口函数
pub fn export_earthwork_xlsx_report(
    file_path: &str,
    req: &ExcelExportRequestDto,
    rtc_origin: [f64; 3],
    grid_cells: &[GeoGridCellDetail],
    section_stations: &[GeoSectionStationSummary],
) -> Result<ExcelExportSummaryDto, String> {
    let t0 = Instant::now();
    let mut sheets: Vec<(String, String)> = Vec::with_capacity(4);
    let mut grid_rows_written: u32 = 0;
    let mut section_rows_written: u32 = 0;
    let mut profile_rows_written: u32 = 0;

    // 工作表 1：工程概况与土方汇总（恒定包含）
    sheets.push(build_overview_sheet(req));

    // 工作表 2：国标方格网法全量逐格明细表
    if req.include_grid_sheet && !grid_cells.is_empty() {
        let (sheet, rows) = build_grid_cells_sheet(&req.project_name, rtc_origin, grid_cells);
        sheets.push(sheet);
        grid_rows_written = rows;
    }

    // 工作表 3：线性工程横断面法全量逐桩号明细表
    if req.include_section_sheet && !section_stations.is_empty() {
        let (sheet, rows) =
            build_section_stations_sheet(&req.project_name, rtc_origin, section_stations);
        sheets.push(sheet);
        section_rows_written = rows;
    }

    // 工作表 4：实时多期高程剖面核验采样明细表
    if let Some(ref prof) = req.profile_sheet {
        if !prof.distances_m.is_empty() && !prof.series.is_empty() {
            let (sheet, rows) = build_profile_sheet(&req.project_name, prof);
            sheets.push(sheet);
            profile_rows_written = rows;
        }
    }

    let sheet_names: Vec<String> = sheets.iter().map(|(n, _)| n.clone()).collect();
    let sheet_count = sheets.len();

    let mut zip = PureZipWriter::new();
    zip.add_file(
        "[Content_Types].xml",
        build_content_types_xml(sheet_count).as_bytes(),
    )?;
    zip.add_file("_rels/.rels", build_root_rels_xml().as_bytes())?;
    zip.add_file(
        "docProps/core.xml",
        build_core_props_xml(&req.project_name).as_bytes(),
    )?;
    zip.add_file(
        "docProps/app.xml",
        build_app_props_xml(&sheet_names).as_bytes(),
    )?;
    zip.add_file(
        "xl/workbook.xml",
        build_workbook_xml(&sheet_names).as_bytes(),
    )?;
    zip.add_file(
        "xl/_rels/workbook.xml.rels",
        build_workbook_rels_xml(sheet_count).as_bytes(),
    )?;
    zip.add_file("xl/styles.xml", build_styles_xml().as_bytes())?;

    for (idx, (_, sheet_xml)) in sheets.into_iter().enumerate() {
        let part_path = format!("xl/worksheets/sheet{}.xml", idx + 1);
        zip.add_file(&part_path, sheet_xml.as_bytes())?;
    }

    let xlsx_bytes = zip.finish()?;
    write_bytes_atomically(file_path, &xlsx_bytes)?;

    Ok(ExcelExportSummaryDto {
        sheet_count: sheet_count as u32,
        grid_rows_written,
        section_rows_written,
        profile_rows_written,
        bytes_written: xlsx_bytes.len() as u64,
        elapsed_seconds: t0.elapsed().as_secs_f64(),
    })
}

