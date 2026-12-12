// 同じ表の各セルやコメントの各段落で、MDC が毎回コンポーネント名を解決し直すのを避ける。
import { ProseA, ProseLi, ProseP, ProseTd, ProseTh, ProseTr } from '#components'

export const wikiProse = {
  a: ProseA,
  li: ProseLi,
  p: ProseP,
  td: ProseTd,
  th: ProseTh,
  tr: ProseTr
}
