/**
 * 文档分类型切块导入——纯文本族提取（小程序版：本地读取，永不上传二进制）
 *
 * 与 frontend/src/utils/textExtract.ts 同一套切块契约，唯一差异是文件读取方式：
 * 浏览器用 File.arrayBuffer() + TextDecoder，小程序改用
 * `uni.getFileSystemManager().readFile({ filePath, encoding })` 直接拿到字符串。
 *
 * - TXT：按段落（空行）累积切块
 * - Markdown：优先按标题层级分段（标题行进块内容、标题文本做块 title），段内过长再按段落累积切
 * - 代码文件：按空行/函数边界切块（顶层 def/function/class/export… 起新块）
 * - 配额与后端 kb-validate 逐字一致：目标块 ~600-800 字、单块硬上限 ≤2000 字、≤20 块
 *   （超出截尾，skipped 告知丢了几块）
 */

/** 契约配额（与后端 kb-validate / pdfExtract 一致） */
const MAX_CHUNKS = 20;
const CHUNK_HARD_MAX = 2000;
const CHUNK_FLUSH_AT = 600;
const TITLE_MAX = 80;

/** 入库块：title 可选（≤80 字），content ≤2000 字 */
export interface DocChunk {
  title?: string;
  content: string;
}

export interface DocExtractResult {
  chunks: DocChunk[];
  /** 超出 20 块上限被截尾丢弃的块数（0 表示没丢） */
  skipped?: number;
}

/**
 * 提取层梗式拒收错误：空文件/坏文件/读不出都走这个类，
 * KB 页捕获后直接 toast，绝不触网。
 */
export class DocExtractError extends Error {
  readonly code: 'EMPTY' | 'PARSE_FAILED' | 'UNSUPPORTED';

  constructor(message: string, code: 'EMPTY' | 'PARSE_FAILED' | 'UNSUPPORTED') {
    super(message);
    this.name = 'DocExtractError';
    this.code = code;
  }
}

/** 文件名 → 默认块 title：去扩展名、压到 80 字以内 */
export function titleFromFilename(fileName: string): string {
  const stem = fileName.replace(/\.[^.]+$/, '').trim();
  return stem.slice(0, TITLE_MAX);
}

/** 拼接块 title（文件名 · 小节标题），仍守 80 字上限 */
function joinTitle(base: string, heading: string): string {
  const joined = `${base} · ${heading}`;
  return joined.length > TITLE_MAX ? joined.slice(0, TITLE_MAX) : joined;
}

/**
 * 共享切块契约：按语义单元累积，达到 ~600 字即收一块（典型块 600-800 字）；
 * 超长单元先落缓冲再按 2000 字硬切；最多 20 块，截尾部分计入 skipped。
 * 各提取器只负责把文档拆成「带可选 title 的语义单元」，配额裁剪统一在这里收口。
 */
export function chunkDocUnits(
  units: Array<{ title?: string; text: string }>,
): { chunks: DocChunk[]; skipped: number } {
  const chunks: DocChunk[] = [];
  let buf = '';
  let bufTitle: string | undefined;
  const flush = (): void => {
    const content = buf.trim();
    if (content) {
      const chunk: DocChunk = { content };
      if (bufTitle) chunk.title = bufTitle;
      chunks.push(chunk);
    }
    buf = '';
    bufTitle = undefined;
  };
  for (const unit of units) {
    const text = unit.text.trim();
    if (!text) continue;
    // 换了小节标题 → 先落上一块，title 不跨节混用
    if (buf && unit.title !== bufTitle) flush();
    if (text.length > CHUNK_HARD_MAX) {
      // 超长单元（无空行的怪排版）：先落当前缓冲，再按硬上限切片
      flush();
      for (let i = 0; i < text.length; i += CHUNK_HARD_MAX) {
        const piece: DocChunk = { content: text.slice(i, i + CHUNK_HARD_MAX) };
        if (unit.title) piece.title = unit.title;
        chunks.push(piece);
      }
      continue;
    }
    if (buf && buf.length + text.length + 1 > CHUNK_HARD_MAX) flush();
    if (!buf) bufTitle = unit.title;
    buf += (buf ? '\n' : '') + text;
    if (buf.length >= CHUNK_FLUSH_AT) flush();
  }
  flush();
  const skipped = Math.max(0, chunks.length - MAX_CHUNKS);
  return { chunks: chunks.slice(0, MAX_CHUNKS), skipped };
}

/** Markdown ATX 标题行：#/##/###… 开头（围栏代码块内的 # 由调用方先排除） */
const MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/**
 * Markdown 拆分：按标题层级分段，每段一个语义单元（标题行保留在正文里，标题文本做 title）；
 * 围栏代码块（```）内的 # 注释不认作标题。
 */
function markdownUnits(text: string, baseTitle: string): Array<{ title?: string; text: string }> {
  const lines = text.split(/\r?\n/);
  const units: Array<{ title?: string; text: string }> = [];
  let current: string[] = [];
  let currentHeading: string | undefined;
  let inFence = false;
  const flushSection = (): void => {
    const body = current.join('\n').trim();
    if (body) {
      units.push({
        title: currentHeading ? joinTitle(baseTitle, currentHeading) : baseTitle,
        text: body,
      });
    }
    current = [];
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence ? MD_HEADING_RE.exec(line) : null;
    if (m) {
      flushSection();
      currentHeading = m[2].trim();
      current.push(line.trim());
      continue;
    }
    current.push(line);
  }
  flushSection();
  return units;
}

/** 代码顶层边界：常见语言的函数/类/导出声明起新块（近似切分，够用就好） */
const CODE_BOUNDARY_RE =
  /^(?:export\s+|public\s+|private\s+|protected\s+|async\s+|static\s+|def\s+|function\s+|class\s+|interface\s+|type\s+|const\s+\w+\s*=\s*(?:\(|async|function)|struct\s+|impl\s+|package\s+|import\s+|from\s+|#\s*(?:include|define)|@)/;

/** 代码文件拆分：空行分段为主，顶层函数/类声明行强制起新块 */
function codeUnits(text: string, baseTitle: string): Array<{ title?: string; text: string }> {
  const lines = text.split(/\r?\n/);
  const units: Array<{ title?: string; text: string }> = [];
  let current: string[] = [];
  const flushBlock = (): void => {
    const body = current.join('\n').trimEnd();
    if (body.trim()) units.push({ title: baseTitle, text: body });
    current = [];
  };
  for (const line of lines) {
    if (line.trim() === '') {
      flushBlock();
      continue;
    }
    // 顶层声明行且缓冲已有内容 → 先落上一块，函数体不被拦腰截断
    if (current.length > 0 && CODE_BOUNDARY_RE.test(line)) flushBlock();
    current.push(line);
  }
  flushBlock();
  return units;
}

/** TXT 拆分：空行分段的段落单元 */
function paragraphUnits(text: string, baseTitle: string): Array<{ title?: string; text: string }> {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({ title: baseTitle, text: p }));
}

/** 按扩展名分派的拆分策略 */
export type TextFlavor = 'md' | 'code' | 'txt';

export function pickTextFlavor(ext: string): TextFlavor {
  const e = ext.toLowerCase();
  if (e === 'md' || e === 'markdown') return 'md';
  if (
    [
      'js', 'mjs', 'cjs', 'ts', 'mts', 'tsx', 'jsx', 'vue', 'py', 'rb', 'go', 'rs',
      'java', 'kt', 'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'php', 'swift', 'sh', 'bash',
      'zsh', 'ps1', 'sql', 'yaml', 'yml', 'toml', 'ini', 'json', 'css', 'scss', 'less',
    ].includes(e)
  ) {
    return 'code';
  }
  return 'txt';
}

/** uni readFile 支持的文本编码子集（只取本模块用得到的几种） */
export type TextEncoding = 'utf8' | 'utf-8' | 'latin1' | 'ascii';

/**
 * 小程序读文本：uni.getFileSystemManager().readFile 指定 encoding 直接拿字符串。
 * UTF-8 优先；出现替换符（U+FFFD）再试 latin1 兜底（老 Windows 中文 txt 常见），
 * 小程序运行时不提供 GBK 解码器，兜底失败就认 UTF-8 结果。
 */
export function readTextFile(filePath: string, encoding: TextEncoding = 'utf8'): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    uni.getFileSystemManager().readFile({
      filePath,
      encoding,
      success: (res) => {
        const data = res.data;
        if (typeof data === 'string') {
          resolve(data);
          return;
        }
        reject(new DocExtractError('这文件军师读成了二进制，换个纯文本试试 🥲', 'PARSE_FAILED'));
      },
      fail: (err) => {
        const msg = (err as { errMsg?: string })?.errMsg ?? '文件读取失败';
        reject(new DocExtractError(`文件没读出来：${msg}`, 'PARSE_FAILED'));
      },
    });
  });
}

async function decodeText(filePath: string): Promise<string> {
  const utf8 = await readTextFile(filePath, 'utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return await readTextFile(filePath, 'latin1');
  } catch {
    return utf8; // 环境不支持 latin1 就认 UTF-8 结果
  }
}

/**
 * TXT/Markdown/代码文件 → 语义切块。
 * 空文件 → DocExtractError('EMPTY') 梗式拒收，由调用方 toast，零网络请求。
 */
export async function extractTextChunks(filePath: string, fileName: string): Promise<DocExtractResult> {
  const ext = fileName.includes('.') ? fileName.split('.').pop()! : '';
  const flavor = pickTextFlavor(ext);
  const baseTitle = titleFromFilename(fileName);

  const text = await decodeText(filePath);
  if (!text.trim()) {
    throw new DocExtractError('这文件比军师的钱包还空，塞点干货再来 🫙', 'EMPTY');
  }

  const units =
    flavor === 'md'
      ? markdownUnits(text, baseTitle)
      : flavor === 'code'
        ? codeUnits(text, baseTitle)
        : paragraphUnits(text, baseTitle);

  const { chunks, skipped } = chunkDocUnits(units);
  if (chunks.length === 0) {
    throw new DocExtractError('这文件军师啃了半天没啃出字，换个格式试试？🥲', 'EMPTY');
  }
  return { chunks, skipped };
}
