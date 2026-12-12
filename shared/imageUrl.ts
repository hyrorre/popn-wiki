export function imageHref(pathname: string, basePath: string) {
  const base = (basePath || '/api/image').replace(/\/+$/, '')
  const path = pathname.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')
  return `${base}/${path}`.replaceAll('(', '%28').replaceAll(')', '%29')
}

export function imageMarkdown(image: { filename: string; url: string }, basePath: string) {
  // MDC の式やコンポーネント、Markdown の装飾を代替テキストとして解釈させない。
  const alt = image.filename.replace(/[\\[\]{}*_`~&:<>]/g, '\\$&')
  return `![${alt}](${imageHref(image.url, basePath)})`
}
