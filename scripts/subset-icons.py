"""从完整 Material Icons 字体里裁出本项目实际用到的图标子集。

Material Icons 用 rlig 连字实现「名字 -> 字形」：
输入 c-o-n-t-e-n-t-_-c-o-p-y 会被替换成单个图标字形。

只做普通子集化是不够的：保留 rlig 特性会把**所有**连字规则及其目标字形
一起带进来（2229 个字形只降到 1912），体积几乎没变。
所以这里先把 GSUB 里的连字规则**裁剪到只留目标图标**，再交给 fontTools 子集化。
"""

import sys

from fontTools import subset
from fontTools.ttLib import TTFont


def ligature_name(first, lig):
    return "".join([first, *lig.Component]).replace("underscore", "_")


def collect_ligatures(font):
    """返回 {图标名: 目标字形名}。"""
    result = {}
    for lookup in font["GSUB"].table.LookupList.Lookup:
        if lookup.LookupType != 4:
            continue
        for subtable in lookup.SubTable:
            for first, items in (getattr(subtable, "ligatures", None) or {}).items():
                for lig in items:
                    result[ligature_name(first, lig)] = lig.LigGlyph
    return result


def prune_ligatures(font, keep_names):
    """把 GSUB 连字表裁到只含 keep_names；返回被保留的目标字形集合。

    注意：连字查表靠两层结构 —— coverage 决定「首字符能否进入本 subtable」，
    ligatures 决定「首字符之后能接什么」。只删 ligatures 而不重建 coverage，
    浏览器连阶段一都进不去，所有图标会退化成逐字母排开的文本。
    所以收尾必须让 coverage 与 ligatures 的键集合保持一致。
    """
    kept_glyphs = set()
    for lookup in font["GSUB"].table.LookupList.Lookup:
        if lookup.LookupType != 4:
            continue
        for subtable in lookup.SubTable:
            ligatures = getattr(subtable, "ligatures", None)
            if not ligatures:
                continue
            for first in list(ligatures):
                items = ligatures[first]
                keep = []
                for lig in items:
                    if ligature_name(first, lig) in keep_names:
                        keep.append(lig)
                        kept_glyphs.add(lig.LigGlyph)
                if keep:
                    ligatures[first] = keep
                else:
                    del ligatures[first]
            # 关键：重建 coverage，只保留仍有连字的首字符
            subtable.coverage = sorted(ligatures.keys())
    return kept_glyphs


def main(argv):
    if len(argv) < 3:
        sys.exit(__doc__)
    src, dst, icons = argv[0], argv[1], argv[2:]

    font = TTFont(src)
    available = collect_ligatures(font)
    missing = [n for n in icons if n not in available]
    if missing:
        sys.exit(f"字体里没有这些图标：{', '.join(missing)}")

    kept_glyphs = prune_ligatures(font, set(icons))

    input_chars = sorted({ch for name in icons for ch in name})
    cmap = font.getBestCmap()
    input_glyphs = {cmap[ord(ch)] for ch in input_chars if ord(ch) in cmap}

    subsetter = subset.Subsetter(
        options=subset.Options(
            layout_features=["rlig"],
            notdef_outline=True,
            glyph_names=False,
            hinting=False,
            recalc_bounds=True,
            drop_tables=["GPOS", "GDEF"],
        )
    )
    subsetter.populate(glyphs=sorted(kept_glyphs | input_glyphs))
    subsetter.subset(font)

    font.save(dst)
    print(f"{dst}: {len(icons)} 个图标 / 保留字形 {len(kept_glyphs | input_glyphs)}")


if __name__ == "__main__":
    main(sys.argv[1:])
