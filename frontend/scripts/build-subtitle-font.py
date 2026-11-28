# -*- coding: utf-8 -*-
"""生成 libass 字幕用的 Noto Sans SC 子集（woff2）。

为什么需要这一步
----------------
libass 在 wasm 里拿不到系统字体，必须自带一份；字体缺失时 JASSUB 是**整片不渲染**
（不是豆腐块），所以这份字体是硬依赖。全量 Noto Sans SC Regular 有 8MB，直接进包
会让首次加载字幕明显变慢，因此只保留「实际会用到」的字符。

裁剪口径
--------
1. GB2312 全部汉字（6763 字，覆盖简体常用 + 次常用）；
2. Big5 一级汉字（约 5902 字，cp950 0xA440–0xC67E），覆盖繁体常用——
   台版/港版字幕直接用繁体，只带简体字集会让这些片子整行变空白；
3. ASCII / 拉丁补充 / 常用标点 / 数学与箭头 / 带圈数字 / 几何图形；
4. CJK 标点、假名（部分日文 ASS 会混用）、全角字符。

实测体积：只带 GB2312 是 1.45MB；加上 Big5 一级 1.87MB；Big5 全量（含次常用
13000+ 字）会涨到 3.28MB，性价比不高，因此只取一级。

依赖（一次性安装）
------------------
    python -m pip install fonttools brotli

用法
----
    # 下载源字体（约 8MB，不进仓库）
    curl -L -o /tmp/NotoSansSC-Regular.otf \\
      https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/SubsetOTF/SC/NotoSansSC-Regular.otf

    python frontend/scripts/build-subtitle-font.py /tmp/NotoSansSC-Regular.otf

产物：frontend/public/fonts/NotoSansSC-Regular.subset.woff2
许可证：同目录 OFL.txt（SIL Open Font License 1.1）
"""

import io
import os
import subprocess
import sys

# 需要保留的 Unicode 区段：(起, 止, 说明)
RANGES = [
    (0x0020, 0x007E, "ASCII"),
    (0x00A0, 0x00FF, "Latin-1 补充"),
    (0x2010, 0x2027, "连字符/破折号/引号"),
    (0x2030, 0x205E, "常用标点"),
    (0x20A0, 0x20BF, "货币符号"),
    (0x2100, 0x214F, "字母式符号"),
    (0x2190, 0x21FF, "箭头"),
    (0x2200, 0x22FF, "数学运算符"),
    (0x2460, 0x24FF, "带圈数字"),
    (0x25A0, 0x25FF, "几何图形"),
    (0x2600, 0x26FF, "杂项符号"),
    (0x3000, 0x303F, "CJK 标点"),
    (0x3040, 0x309F, "平假名"),
    (0x30A0, 0x30FF, "片假名"),
    (0xFE10, 0xFE1F, "竖排标点"),
    (0xFF00, 0xFFEF, "全角/半角形式"),
]


def build_charset() -> str:
    chars = set()

    for start, end, label in RANGES:
        for cp in range(start, end + 1):
            chars.add(chr(cp))

    # GB2312 全部汉字：用 Python 内置 codec 枚举，不依赖外部字表文件
    gb_count = 0
    for hi in range(0xB0, 0xF8):  # 一级字 0xB0A1-0xD7F9，二级字 0xD8A1-0xF7FE
        for lo in range(0xA1, 0xFF):
            raw = bytes([hi, lo])
            try:
                ch = raw.decode("gb2312")
            except UnicodeDecodeError:
                continue
            if ch not in chars:
                chars.add(ch)
            gb_count += 1

    # Big5 一级汉字（繁体常用）：0xA440-0xC67E，用 cp950 解码（含港版补充字符）
    big5_count = 0
    for hi in range(0xA4, 0xC7):
        for lo in range(0x40, 0xFF):
            try:
                ch = bytes([hi, lo]).decode("cp950")
            except UnicodeDecodeError:
                continue
            if ch not in chars:
                chars.add(ch)
                big5_count += 1

    # 一些字表之外但字幕里常见的字（粤语口语字、〇 等符号已在上面区段内）
    for ch in "冇咁嘅嘢哋睇嚟畀佢":
        chars.add(ch)

    print(
        f"charset: {len(chars)} 字（GB2312 汉字 {gb_count}，Big5 一级新增 {big5_count}）",
        flush=True,
    )
    return "".join(sorted(chars))


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 1

    src = sys.argv[1]
    if not os.path.exists(src):
        print(f"找不到源字体：{src}")
        return 1

    here = os.path.dirname(os.path.abspath(__file__))
    out_dir = os.path.normpath(os.path.join(here, "..", "public", "fonts"))
    os.makedirs(out_dir, exist_ok=True)
    out_font = os.path.join(out_dir, "NotoSansSC-Regular.subset.woff2")
    charset_file = os.path.join(out_dir, ".charset.tmp")
    charset = build_charset()

    with io.open(charset_file, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(charset)

    cmd = [
        sys.executable,
        "-m",
        "fontTools.subset",
        src,
        f"--text-file={charset_file}",
        f"--output-file={out_font}",
        "--flavor=woff2",
        # 保留全部布局特性（含竖排、标点压缩），否则 libass 排版会和桌面端不一致
        "--layout-features=*",
        "--name-IDs=*",
        "--name-legacy",
        "--name-languages=*",
        "--glyph-names",
        "--symbol-cmap",
        "--legacy-cmap",
        "--notdef-glyph",
        "--notdef-outline",
        "--recommended-glyphs",
        "--drop-tables+=DSIG",
    ]
    print("running pyftsubset ...", flush=True)
    subprocess.run(cmd, check=True)
    os.remove(charset_file)

    size = os.path.getsize(out_font)
    print(f"输出：{out_font}  {size / 1024 / 1024:.2f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
