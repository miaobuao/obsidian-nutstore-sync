export function escapeLanXmlText(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;')
}

function buildLanDeltaEntryXml(entry: {
	path: string
	size: number
	isDeleted: boolean
	isDir: boolean
	modified: string
	revision?: number
}): string {
	const revision =
		entry.revision === undefined
			? ''
			: `\n      <s:revision>${entry.revision}</s:revision>`
	return `<s:entry>
      <s:path>${escapeLanXmlText(entry.path)}</s:path>
      <s:size>${entry.size}</s:size>
      <s:isDeleted>${entry.isDeleted ? 'true' : 'false'}</s:isDeleted>
      <s:isDir>${entry.isDir ? 'true' : 'false'}</s:isDir>
      <s:modified>${escapeLanXmlText(entry.modified)}</s:modified>${revision}
    </s:entry>`
}

export function buildLanDeltaXml(input: {
	reset: boolean
	cursor: string
	entries: Array<{
		path: string
		size: number
		isDeleted: boolean
		isDir: boolean
		modified: string
		revision?: number
	}>
}): string {
	const entries = input.entries.map(buildLanDeltaEntryXml).join('\n    ')
	return `<?xml version="1.0" encoding="utf-8"?>
<s:response xmlns:s="http://ns.jianguoyun.com">
  <s:reset>${input.reset ? 'true' : 'false'}</s:reset>
  <s:cursor>${escapeLanXmlText(input.cursor)}</s:cursor>
  <s:hasMore>false</s:hasMore>
  <s:delta>${entries ? `\n    ${entries}\n  ` : ''}</s:delta>
</s:response>`
}

export function buildLanLatestCursorXml(cursor: string): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<s:response xmlns:s="http://ns.jianguoyun.com">
  <s:cursor>${escapeLanXmlText(cursor)}</s:cursor>
</s:response>`
}
