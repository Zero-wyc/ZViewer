/**
 * 评论数徽章几何：把评论数画在 SVG 胶囊上的小徽章，宽度按字数线性增长
 */

/** 评论数徽章胶囊宽度（首字符 13.8，后续每字符约 +7） */
export function badgeWidth(text: string): number {
  return 13.8 + Math.max(0, text.length - 1) * 7
}
