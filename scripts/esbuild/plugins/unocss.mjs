import fs from 'node:fs'
import jiti from 'jiti'
import path from 'node:path'
import { transform } from 'esbuild'
import postcss from 'postcss'
import postcssMergeRules from 'postcss-merge-rules'
import { createGenerator, escapeSelector, expandVariantGroup } from 'unocss'
import { removeInlineSourceMap } from './output-source.mjs'

const UNO_CLASS_REGEX = /(["'`]):uno(?:-(\S+))?:\s([\s\S]*?)\1/g
const SELECTOR_BOUNDARY = /[\s:.,>+~)[\]]/

const loadConfig = jiti(import.meta.url, { moduleCache: false })

async function createUnoGenerator() {
	const config = await loadConfig.import('../../../uno.config.ts', {
		default: true,
	})
	return createGenerator(config)
}

/**
 * Splits a `:uno:` class body into tokens while preserving `${...}` template
 * expressions and class-name text directly concatenated with them.
 */
function splitClassBody(body, isTemplate) {
	const tokens = []
	let word = ''
	let parenDepth = 0
	let index = 0

	const flushWord = () => {
		if (!word) return
		tokens.push({ kind: 'word', value: word })
		word = ''
	}

	while (index < body.length) {
		const ch = body[index]
		if (isTemplate && ch === '$' && body[index + 1] === '{') {
			flushWord()
			let depth = 1
			let cursor = index + 2
			let quote = null
			while (cursor < body.length && depth > 0) {
				const exprChar = body[cursor]
				if (quote) {
					if (exprChar === '\\') {
						cursor += 2
						continue
					}
					if (exprChar === quote) quote = null
				} else if (exprChar === "'" || exprChar === '"' || exprChar === '`') {
					quote = exprChar
				} else if (exprChar === '{') {
					depth++
				} else if (exprChar === '}') {
					depth--
				}
				cursor++
			}
			tokens.push({ kind: 'expr', value: body.slice(index, cursor) })
			index = cursor
			continue
		}
		if (/\s/.test(ch)) {
			if (parenDepth > 0) {
				word += ch
			} else {
				flushWord()
				if (tokens[tokens.length - 1]?.kind !== 'space') {
					tokens.push({ kind: 'space', value: ' ' })
				}
			}
			index++
			continue
		}
		if (ch === '(') parenDepth++
		else if (ch === ')' && parenDepth > 0) parenDepth--
		word += ch
		index++
	}
	flushWord()

	const parts = []
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]
		if (token.kind !== 'word') {
			parts.push(token)
			continue
		}
		const adjacentToExpression =
			tokens[i - 1]?.kind === 'expr' || tokens[i + 1]?.kind === 'expr'
		if (adjacentToExpression) {
			parts.push({ kind: 'raw', value: token.value })
			continue
		}
		const expanded = expandVariantGroup(token.value)
			.split(/\s+/)
			.filter(Boolean)
		expanded.forEach((value, expandedIndex) => {
			if (expandedIndex > 0) parts.push({ kind: 'space', value: ' ' })
			parts.push({ kind: 'token', value })
		})
	}
	return parts
}

/**
 * Rewrites `:uno:` utility tokens in production JS to deterministic atomic
 * `ns-u*` classes so utilities are shared across components without polluting
 * Obsidian's global class namespace.
 */
export async function transformAtomicUnoClasses(source, uno) {
	if (!source.includes(':uno')) {
		return { js: source, tokenToClass: new Map() }
	}

	const matches = [...source.matchAll(UNO_CLASS_REGEX)]
	if (matches.length === 0) {
		return { js: source, tokenToClass: new Map() }
	}

	const parsedMatches = matches.map((match) => ({
		start: match.index + 1,
		end: match.index + match[0].length - 1,
		parts: splitClassBody(match[3], match[1] === '`'),
	}))

	const candidateTokens = new Set()
	for (const match of parsedMatches) {
		for (const part of match.parts) {
			if (part.kind === 'token') candidateTokens.add(part.value)
		}
	}

	const recognized = []
	await Promise.all(
		Array.from(candidateTokens, async (token) => {
			if (await uno.parseToken(token)) recognized.push(token)
		}),
	)
	recognized.sort()

	const tokenToClass = new Map()
	for (let i = 0; i < recognized.length; i++) {
		tokenToClass.set(recognized[i], `ns-u${i.toString(36)}`)
	}

	const replacements = parsedMatches.map((match) => {
		const seen = new Set()
		let content = ''
		let pendingSpace = false
		for (const part of match.parts) {
			if (part.kind === 'space') {
				if (content) pendingSpace = true
				continue
			}
			if (part.kind === 'token') {
				const next = tokenToClass.get(part.value) ?? part.value
				if (seen.has(next)) continue
				seen.add(next)
				if (pendingSpace && content) content += ' '
				content += next
				pendingSpace = false
				continue
			}
			if (pendingSpace && content) content += ' '
			content += part.value
			pendingSpace = false
		}
		return {
			start: match.start,
			end: match.end,
			content,
		}
	})

	const js = replacements
		.sort((first, second) => second.start - first.start)
		.reduce(
			(acc, replacement) =>
				acc.slice(0, replacement.start) +
				replacement.content +
				acc.slice(replacement.end),
			source,
		)

	return { js, tokenToClass }
}

function replaceSelectorClass(selector, escapedToken, targetClass) {
	const needle = `.${escapedToken}`
	if (!selector.includes(needle)) return selector

	let cursor = 0
	let result = ''
	while (true) {
		const pos = selector.indexOf(needle, cursor)
		if (pos === -1) {
			result += selector.slice(cursor)
			break
		}
		const prev = pos > 0 ? selector[pos - 1] : ''
		const next = selector[pos + needle.length]
		const isBoundary = prev !== '\\' && (!next || SELECTOR_BOUNDARY.test(next))
		if (isBoundary) {
			result += selector.slice(cursor, pos) + `.${targetClass}`
		} else {
			result += selector.slice(cursor, pos + needle.length)
		}
		cursor = pos + needle.length
	}
	return result
}

function createAtomicUnoPostcssPlugin(tokenToClass) {
	const escapedEntries = Array.from(tokenToClass.entries())
		.map(([token, className]) => [escapeSelector(token), className])
		.sort((first, second) => second[0].length - first[0].length)

	return {
		postcssPlugin: 'ns-atomic-unocss',
		Once(root) {
			if (escapedEntries.length > 0) {
				root.walkRules((rule) => {
					let selector = rule.selector
					for (const [escaped, targetClass] of escapedEntries) {
						selector = replaceSelectorClass(selector, escaped, targetClass)
					}
					rule.selector = selector
				})
			}

			// Factor identical mask boilerplate out of `--un-icon` rules so
			// icon rules only carry their unique SVG data URI.
			const maskGroups = new Map()
			root.walkRules((rule) => {
				if (rule.parent?.type !== 'root') return
				const decls = rule.nodes?.filter((node) => node.type === 'decl') ?? []
				const iconDecl = decls.find((decl) => decl.prop === '--un-icon')
				if (!iconDecl || decls.length <= 1) return

				const sharedDecls = decls.filter((decl) => decl !== iconDecl)
				const key = sharedDecls
					.map((decl) => `${decl.prop}:${decl.value}`)
					.join(';')
				let group = maskGroups.get(key)
				if (!group) {
					group = {
						anchor: rule,
						selectors: [],
						decls: sharedDecls.map((decl) => decl.clone()),
					}
					maskGroups.set(key, group)
				}
				group.selectors.push(rule.selector)
				for (const decl of sharedDecls) decl.remove()
			})

			for (const group of maskGroups.values()) {
				const sharedRule = postcss.rule({
					selector: group.selectors.join(','),
				})
				sharedRule.append(group.decls)
				group.anchor.before(sharedRule)
			}
		},
	}
}

export async function readDevelopmentUnoSource(metafile) {
	const sourceRoot = path.resolve('src')
	const sourcePaths = new Set(
		Object.keys(metafile?.inputs ?? {})
			.map((inputPath) => path.resolve(inputPath))
			.filter(
				(inputPath) =>
					inputPath === sourceRoot ||
					inputPath.startsWith(`${sourceRoot}${path.sep}`),
			),
	)

	if (sourcePaths.size === 0) return undefined

	return (
		await Promise.all(
			Array.from(sourcePaths, (sourcePath) =>
				fs.promises.readFile(sourcePath, 'utf8'),
			),
		)
	).join('\n')
}

export async function finalizeUnoCss({ js, css, prod, cssPath, scanSource }) {
	const uno = await createUnoGenerator()
	let transformedJs = js
	let generatedCss

	if (prod) {
		const transformed = await transformAtomicUnoClasses(js, uno)
		transformedJs = transformed.js
		const rawUnoCss = (
			await uno.generate(new Set(transformed.tokenToClass.keys()))
		).css
		generatedCss = (
			await postcss([
				createAtomicUnoPostcssPlugin(transformed.tokenToClass),
				postcssMergeRules(),
			]).process(rawUnoCss, { from: cssPath })
		).css
	} else {
		generatedCss = (await uno.generate(removeInlineSourceMap(scanSource ?? js)))
			.css
	}

	const transformedCss = await postcss([postcssMergeRules()]).process(
		css.replace('@unocss;', () => generatedCss),
		{ from: cssPath },
	)
	// The generated CSS is assembled after esbuild's own minify pass.
	const finalCss = prod
		? (
				await transform(transformedCss.css, {
					loader: 'css',
					minify: true,
					legalComments: 'none',
				})
			).code
		: transformedCss.css

	return {
		js: transformedJs,
		css: finalCss,
	}
}
