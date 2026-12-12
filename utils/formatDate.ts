// コメントごとにロケールと書式を解決し直さず、同じアプリ設定の間だけ共有する。
const formatters = new WeakMap<object, Intl.DateTimeFormat>()

export const formatDate = (dateStr: string) => {
  const { format } = useAppConfig()
  let formatter = formatters.get(format)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(format.locale, format.dateTimeFormatOptions)
    formatters.set(format, formatter)
  }
  const date = new Date(dateStr)
  return Number.isNaN(date.getTime()) ? date.toString() : formatter.format(date)
}
