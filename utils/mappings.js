import Bottleneck from 'bottleneck'
import fs from 'fs'
import path from 'path'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

export const DATA_DIR = './data'
export const MAPPINGS_PATH = path.join(DATA_DIR, 'mappings.json')
export const TRACKS_PATH = path.join(DATA_DIR, 'tracks.json')

const RAW_REPO = process.env.GITHUB_REPOSITORY || 'SIMPLYAKIB/AnimeMappings'
const RAW_BRANCH = process.env.GITHUB_REF_NAME || 'main'
export const RAW_MAPPINGS_URL = `https://raw.githubusercontent.com/${RAW_REPO}/${RAW_BRANCH}/data/mappings.json`
export const RAW_TRACKS_URL = `https://raw.githubusercontent.com/${RAW_REPO}/${RAW_BRANCH}/data/tracks.json`

// Upstream mapping databases and ongoing schedule sources.
export const SOURCES = {
    Anibridge: 'https://github.com/anibridge/anibridge-mappings/releases/latest/download/mappings.json',
    Fribb: 'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json',
    AnimeApi: 'https://raw.githubusercontent.com/nattadasu/animeApi/refs/heads/v3/database/animeapi.json',
    Arm: 'https://raw.githubusercontent.com/kawaiioverflow/arm/refs/heads/master/arm.json',
    Kometa: 'https://raw.githubusercontent.com/Kometa-Team/Anime-IDs/master/anime_ids.json',
    BangumiData: 'https://cdn.jsdelivr.net/npm/bangumi-data@0.3/dist/data.json',
    Animap: 'https://github.com/cplieger/animap/releases/latest/download/animap.json',
    AnimeListsXml: 'https://raw.githubusercontent.com/Anime-Lists/anime-lists/master/anime-list-master.xml',
    OngoingSub: 'https://raw.githubusercontent.com/SIMPLYAKIB/AnimeSchedules/refs/heads/main/data/sub.json'
}

const CORE_MATCH_KEYS = ['AniListId', 'MyAnimeListId']

const UNIQUE_ID_KEYS = [
    'AniListId',
    'MyAnimeListId',
    'AniDbId',
    'KitsuId',
    'AniSearchId',
    'LiveChartId',
    'AnimePlanetId',
    'AnimeNewsNetworkId',
    'AnimeCountdownId',
    'SimklId',
    'AnnictId',
    'NotifyId',
    'HikkaId',
    'KaizeId',
    'NautiljonId',
    'SilverYashaId',
    'OtakotakuId',
    'LetterboxdId',
    'BangumiId'
]

const SECONDARY_UNIQUE_KEYS = UNIQUE_ID_KEYS.filter(key => !CORE_MATCH_KEYS.includes(key))

// --- Basic value helpers ---

function NowUnixSeconds() {
    return Math.floor(Date.now() / 1_000)
}

export function ToPositiveInt(value) {
    if (value === null || value === undefined || value === '') return null
    const num = Number(value)
    return Number.isInteger(num) && num > 0 ? num : null
}

export function ToNonEmptyString(value) {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
}

export function NormalizeType(raw) {
    if (!raw || typeof raw !== 'string') return null
    const val = raw.trim().toUpperCase().replace(/[\s-]+/g, '_')
    switch (val) {
        case 'TV':
        case 'TV_SHOW':
        case 'TV_SHORT':
            return 'Tv Show'
        case 'MOVIE':
            return 'Movie'
        case 'SPECIAL':
        case 'TV_SPECIAL':
            return 'Special'
        case 'OVA':
            return 'OVA'
        case 'ONA':
            return 'ONA'
        case 'MUSIC':
            return 'Music'
        case 'PV':
            return 'PV'
        case 'CM':
            return 'CM'
        default:
            return null
    }
}

// --- Season & episode range parsing (AniBridge, animap, Anime-Lists XML) ---

function ParseAnibridgeRangeParts(raw) {
    if (raw === null || raw === undefined) return []
    const str = String(raw).trim()
    if (!str) return []

    const parts = []
    for (const token of str.split(',')) {
        const rangePart = token.split('|')[0].trim()
        if (!rangePart) continue

        if (rangePart.includes('-')) {
            const [startStr, endStr] = rangePart.split('-')
            if (!startStr || startStr.trim() === '') continue
            const start = Number(startStr)
            if (!Number.isInteger(start) || start < 1) continue
            if (endStr === '' || endStr === undefined) {
                parts.push({ start, end: null })
            } else {
                if (endStr.trim() === '') continue
                const end = Number(endStr)
                if (Number.isInteger(end) && end >= start) {
                    parts.push({ start, end })
                }
            }
        } else {
            const single = Number(rangePart)
            if (Number.isInteger(single) && single >= 1) {
                parts.push({ start: single, end: single })
            }
        }
    }
    return parts
}

/**
 * Compresses episode mappings ordered by source episode number into sequential
 * `{ Season, Start, End }` segments without collapsing non-contiguous seasons.
 */
export function CompressOrderedEpisodePairs(pairs) {
    if (!Array.isArray(pairs) || pairs.length === 0) return null
    const sorted = pairs
        .filter(p =>
            p &&
            Number.isInteger(p.srcEp) &&
            Number.isInteger(p.season) && p.season >= 0 &&
            Number.isInteger(p.episode) && p.episode >= 1
        )
        .sort((a, b) => a.srcEp - b.srcEp)

    if (sorted.length === 0) return null

    const segments = []
    for (const p of sorted) {
        const prev = segments[segments.length - 1]
        if (
            prev &&
            prev.Season === p.season &&
            prev._lastSrc !== null &&
            p.srcEp === prev._lastSrc + 1 &&
            prev.End !== null &&
            p.episode === prev.End + 1
        ) {
            prev.End = p.episode
            prev._lastSrc = p.srcEp
        } else if (prev && prev._lastSrc === p.srcEp) {
            continue
        } else {
            segments.push({ Season: p.season, Start: p.episode, End: p.episode, _lastSrc: p.srcEp })
        }
    }

    return segments.map(({ Season, Start, End }) => ({ Season, Start, End }))
}

/**
 * Merges back-to-back segments for the same Season when they repeat, touch,
 * or overlap going forward. Leaves gaps, season switches, and reversed
 * broadcast-order segments untouched.
 */
export function MergeAdjacentSeasonSegments(segments) {
    if (!Array.isArray(segments) || segments.length < 2) return segments
    const merged = []
    for (const cur of segments) {
        if (!cur) continue
        const prev = merged[merged.length - 1]
        const sameSeason =
            prev &&
            prev.Season === cur.Season &&
            prev.Start !== null &&
            cur.Start !== null
        const canMerge =
            sameSeason &&
            cur.Start >= prev.Start &&
            (prev.End === null || cur.Start <= prev.End + 1)
        if (canMerge) {
            prev.End = (prev.End === null || cur.End === null) ? null : Math.max(prev.End, cur.End)
        } else {
            merged.push({ ...cur })
        }
    }
    return merged
}

function BuildOrderedAnibridgeSegments(rawEntries) {
    if (!rawEntries || rawEntries.length === 0) return null
    const expanded = []
    for (const Item of rawEntries) {
        const srcParts = ParseAnibridgeRangeParts(Item.lhs)
        const dstParts = ParseAnibridgeRangeParts(Item.rhs)
        if (srcParts.length === 0 || dstParts.length === 0) continue

        if (srcParts.length === dstParts.length) {
            for (let i = 0; i < srcParts.length; i++) {
                expanded.push({
                    srcStart: srcParts[i].start,
                    srcEnd: srcParts[i].end,
                    season: Item.season,
                    start: dstParts[i].start,
                    end: dstParts[i].end
                })
            }
        } else {
            const srcMin = Math.min(...srcParts.map(p => p.start))
            const srcMax = srcParts.some(p => p.end === null) ? null : Math.max(...srcParts.map(p => p.end))
            const dstMin = Math.min(...dstParts.map(p => p.start))
            const dstMax = dstParts.some(p => p.end === null) ? null : Math.max(...dstParts.map(p => p.end))
            expanded.push({
                srcStart: srcMin,
                srcEnd: srcMax,
                season: Item.season,
                start: dstMin,
                end: dstMax
            })
        }
    }

    if (expanded.length === 0) return null
    expanded.sort((a, b) => a.srcStart - b.srcStart || (a.srcEnd ?? Infinity) - (b.srcEnd ?? Infinity))

    const segments = []
    for (const cur of expanded) {
        const prev = segments[segments.length - 1]
        if (
            prev &&
            prev.Season === cur.season &&
            prev._srcEnd !== null &&
            cur.srcStart === prev._srcEnd + 1 &&
            prev.End !== null &&
            cur.start === prev.End + 1
        ) {
            prev.End = cur.end
            prev._srcEnd = cur.srcEnd
        } else {
            segments.push({
                Season: cur.season,
                Start: cur.start,
                End: cur.end,
                _srcEnd: cur.srcEnd
            })
        }
    }

    return segments.map(({ Season, Start, End }) => ({ Season, Start, End }))
}

function ParseXmlAttrs(attrString) {
    const attrs = {}
    const re = /([a-zA-Z0-9_:-]+)="([^"]*)"/g
    let m
    while ((m = re.exec(attrString)) !== null) {
        attrs[m[1]] = m[2]
    }
    return attrs
}

function ParseXmlInt(value) {
    if (value === undefined || value === null || value === '') return null
    const num = Number(value)
    return Number.isInteger(num) ? num : null
}

function ParseXmlSeason(value) {
    if (value === undefined || value === null || value === '') return null
    if (value.toLowerCase() === 'a') return 'a'
    return ParseXmlInt(value)
}

function ParseXmlPairList(body) {
    const pairs = []
    if (!body) return pairs
    for (const token of body.split(';')) {
        const trimmed = token.trim()
        if (!trimmed) continue
        const [srcStr, dstStr] = trimmed.split('-')
        const src = ParseXmlInt(srcStr)
        const dst = ParseXmlInt(dstStr)
        if (src !== null && dst !== null) pairs.push({ src, dst })
    }
    return pairs
}

function ParseAnimeListsXml(xmlText) {
    const byAnidb = new Map()
    if (!xmlText) return byAnidb
    const animeRe = /<anime\b([^>]*)>([\s\S]*?)<\/anime>/g
    let match

    while ((match = animeRe.exec(xmlText)) !== null) {
        const attrs = ParseXmlAttrs(match[1] || '')
        const body = match[2] || ''
        const anidbId = ToPositiveInt(attrs.anidbid)
        if (anidbId === null) continue

        const mappingListMatch = body.match(/<mapping-list>([\s\S]*?)<\/mapping-list>/)
        const rules = []
        if (mappingListMatch) {
            const ruleRe = /<mapping\b([^>]*?)(?:\/>|>([\s\S]*?)<\/mapping>)/g
            let rm
            while ((rm = ruleRe.exec(mappingListMatch[1])) !== null) {
                const rAttrs = ParseXmlAttrs(rm[1] || '')
                rules.push({
                    anidbSeason: ParseXmlInt(rAttrs.anidbseason),
                    tvdbSeason: ParseXmlSeason(rAttrs.tvdbseason),
                    tmdbSeason: ParseXmlSeason(rAttrs.tmdbseason),
                    start: ParseXmlInt(rAttrs.start),
                    end: ParseXmlInt(rAttrs.end),
                    offset: ParseXmlInt(rAttrs.offset) ?? 0,
                    pairs: ParseXmlPairList((rm[2] || '').trim())
                })
            }
        }

        byAnidb.set(anidbId, {
            anidbId,
            tvdbId: ToPositiveInt(attrs.tvdbid),
            defaultTvdbSeason: ParseXmlSeason(attrs.defaulttvdbseason),
            episodeOffset: ParseXmlInt(attrs.episodeoffset) ?? 0,
            tmdbTvId: ToPositiveInt(attrs.tmdbtv),
            tmdbSeason: ParseXmlSeason(attrs.tmdbseason),
            tmdbOffset: ParseXmlInt(attrs.tmdboffset) ?? 0,
            rules
        })
    }

    return byAnidb
}

function ResolveXmlRegularEpisode(xmlEntry, Target, epNum) {
    if (!xmlEntry) return null
    const seasonField = Target === 'tmdb' ? 'tmdbSeason' : 'tvdbSeason'

    for (const rule of xmlEntry.rules) {
        if (rule.anidbSeason !== 1) continue
        const dstSeason = rule[seasonField]
        if (typeof dstSeason !== 'number' || dstSeason < 0) continue
        for (const pair of rule.pairs) {
            if (pair.src === epNum) {
                return pair.dst > 0 ? { season: dstSeason, episode: pair.dst } : null
            }
        }
    }

    for (const rule of xmlEntry.rules) {
        if (rule.anidbSeason !== 1) continue
        const dstSeason = rule[seasonField]
        if (typeof dstSeason !== 'number' || dstSeason < 0 || rule.start === null) continue
        if (epNum >= rule.start && (rule.end === null || epNum <= rule.end)) {
            const ep = epNum + rule.offset
            return ep >= 1 ? { season: dstSeason, episode: ep } : null
        }
    }

    const defaultSeason = Target === 'tmdb' ? xmlEntry.tmdbSeason : xmlEntry.defaultTvdbSeason
    const globalOffset = Target === 'tmdb' ? xmlEntry.tmdbOffset : xmlEntry.episodeOffset
    if (typeof defaultSeason === 'number' && defaultSeason >= 0) {
        const ep = epNum + globalOffset
        return ep >= 1 ? { season: defaultSeason, episode: ep } : null
    }
    return null
}

function BuildOrderedSegmentsFromAnimap(animapEntry, animapAnimeById) {
    if (!animapEntry?.parts?.length) return { tvdbSegments: null, maxRegularEp: 0, tvdbId: null }
    const pairs = []
    let maxRegularEp = 0
    let tvdbId = null

    for (const part of animapEntry.parts) {
        if (part.kind !== 'regular') continue
        const anime = animapAnimeById.get(part.anidb_id)
        if (!anime) continue
        if (tvdbId === null && Number.isInteger(anime.tvdb_id) && anime.tvdb_id > 0) {
            tvdbId = anime.tvdb_id
        }
        const pStart = part.start ?? -Infinity
        const pEnd = part.end ?? Infinity

        for (const block of anime.episodes || []) {
            if (block.kind !== 'regular') continue
            const oStart = Math.max(block.start, pStart)
            const oEnd = Math.min(block.end, pEnd)
            if (oStart > oEnd) continue
            if (oEnd > maxRegularEp) maxRegularEp = oEnd

            const tvdbEntry = Array.isArray(block.tvdb) && block.tvdb.length > 0 ? block.tvdb[0] : null
            if (!tvdbEntry || !Number.isInteger(tvdbEntry.season) || tvdbEntry.season < 0) continue

            for (let srcEp = oStart; srcEp <= oEnd; srcEp++) {
                const blockOffset = srcEp - block.start
                const tvdbEp = tvdbEntry.episode + blockOffset
                if (Number.isInteger(tvdbEp) && tvdbEp >= 1) {
                    pairs.push({ srcEp, season: tvdbEntry.season, episode: tvdbEp })
                }
            }
        }
    }

    return {
        tvdbSegments: CompressOrderedEpisodePairs(pairs),
        maxRegularEp,
        tvdbId
    }
}

function BuildOrderedSegmentsFromXml(xmlEntry, Target, maxEpHint = 0) {
    if (!xmlEntry) return null
    const seasonField = Target === 'tmdb' ? 'tmdbSeason' : 'tvdbSeason'
    let maxEp = maxEpHint || 0
    let hasRule = false

    for (const rule of xmlEntry.rules) {
        if (rule.anidbSeason !== 1) continue
        const dstSeason = rule[seasonField]
        if (typeof dstSeason !== 'number' || dstSeason < 0) continue
        hasRule = true
        if (rule.end !== null && rule.end > maxEp) maxEp = rule.end
        if (rule.start !== null && rule.start > maxEp) maxEp = rule.start
        for (const p of rule.pairs) {
            if (p.src > maxEp) maxEp = p.src
        }
    }

    if (maxEp > 0) {
        const pairs = []
        for (let ep = 1; ep <= maxEp; ep++) {
            const resolved = ResolveXmlRegularEpisode(xmlEntry, Target, ep)
            if (resolved) pairs.push({ srcEp: ep, season: resolved.season, episode: resolved.episode })
        }
        const compressed = CompressOrderedEpisodePairs(pairs)
        if (compressed) return compressed
    }

    if (!hasRule) {
        const defaultSeason = Target === 'tmdb' ? xmlEntry.tmdbSeason : xmlEntry.defaultTvdbSeason
        const globalOffset = Target === 'tmdb' ? xmlEntry.tmdbOffset : xmlEntry.episodeOffset
        if (typeof defaultSeason === 'number' && defaultSeason >= 0) {
            return [{ Season: defaultSeason, Start: Math.max(1, 1 + globalOffset), End: null }]
        }
    }

    return null
}

function ExtractAnibridgeEpisodeSegments(subMap) {
    if (!subMap || typeof subMap !== 'object') {
        return { tmdbShowId: null, tmdbSegments: null, tvdbShowId: null, tvdbSegments: null }
    }

    let tmdbShowId = null
    let tvdbShowId = null
    const tmdbRangeEntries = []
    const tvdbRangeEntries = []

    const subEntries = Object.entries(subMap).sort(([a], [b]) => a.localeCompare(b))
    for (const [subKey, rangeObj] of subEntries) {
        const parts = subKey.split(':')
        const prefix = parts[0]
        if (prefix !== 'tmdb_show' && prefix !== 'tvdb_show') continue

        const showId = ToPositiveInt(parts[1])
        const seasonMatch = parts[2]?.match(/^s(\d+)$/i)
        if (showId === null || !seasonMatch || !rangeObj || typeof rangeObj !== 'object') continue

        const season = Number(seasonMatch[1])
        if (prefix === 'tmdb_show') {
            if (tmdbShowId === null) tmdbShowId = showId
            if (showId === tmdbShowId) {
                for (const [lhs, rhs] of Object.entries(rangeObj)) {
                    tmdbRangeEntries.push({ season, lhs, rhs })
                }
            }
        } else {
            if (tvdbShowId === null) tvdbShowId = showId
            if (showId === tvdbShowId) {
                for (const [lhs, rhs] of Object.entries(rangeObj)) {
                    tvdbRangeEntries.push({ season, lhs, rhs })
                }
            }
        }
    }

    return {
        tmdbShowId,
        tmdbSegments: BuildOrderedAnibridgeSegments(tmdbRangeEntries),
        tvdbShowId,
        tvdbSegments: BuildOrderedAnibridgeSegments(tvdbRangeEntries)
    }
}

/**
 * Applies ordered TvdbSeason and TmdbSeason segments.
 * TVDB order: animap -> Anime-Lists XML -> Fribb -> AniBridge fallback.
 * TMDB order: Anime-Lists XML -> Fribb -> AniBridge fallback.
 * Movies are skipped because they do not use season mappings.
 */
export function ApplyOrderedSeasonSegments(entries, animapData, xmlText, anibridgeData = null) {
    const animapByAl = new Map()
    const animapByMal = new Map()
    const animapByAnidb = new Map()
    const animapAnimeById = new Map()

    if (animapData) {
        for (const a of animapData.anime || []) {
            animapAnimeById.set(a.anidb_id, a)
        }
        for (const e of animapData.entries || []) {
            if (e.anilist_id) animapByAl.set(e.anilist_id, e)
            for (const malId of e.ids?.mal || []) {
                if (!animapByMal.has(malId)) animapByMal.set(malId, e)
            }
            for (const adbId of e.ids?.anidb || []) {
                if (!animapByAnidb.has(adbId)) animapByAnidb.set(adbId, e)
            }
        }
    }

    const xmlByAnidb = ParseAnimeListsXml(xmlText)
    const hasAnibridge = anibridgeData && typeof anibridgeData === 'object'
    let tvdbFromAnimap = 0
    let tvdbFromXml = 0
    let tvdbFromFribb = 0
    let tvdbFromAnibridge = 0
    let tmdbFromXml = 0
    let tmdbFromFribb = 0
    let tmdbFromAnibridge = 0

    for (const Entry of entries) {
        if (Entry.Type === 'Movie') continue

        const animapEntry =
            (Entry.AniListId && animapByAl.get(Entry.AniListId)) ||
            (Entry.MyAnimeListId && animapByMal.get(Entry.MyAnimeListId)) ||
            (Entry.AniDbId && animapByAnidb.get(Entry.AniDbId)) ||
            null

        const xmlEntry = Entry.AniDbId ? xmlByAnidb.get(Entry.AniDbId) : null
        let maxRegularEp = 0
        let tvdbSet = false
        let tmdbSet = false

        if (animapEntry) {
            const { tvdbSegments, maxRegularEp: animapMax, tvdbId } = BuildOrderedSegmentsFromAnimap(animapEntry, animapAnimeById)
            maxRegularEp = animapMax
            const tvdbCompatible = !Entry.TvdbId || !tvdbId || Entry.TvdbId === tvdbId
            if (tvdbSegments && tvdbCompatible) {
                Entry.TvdbSeason = tvdbSegments
                tvdbFromAnimap++
                tvdbSet = true
            }
        }

        if (xmlEntry) {
            const currentTvdb = Entry._meta?.tvdbShowId ?? Entry.TvdbId
            const xmlTvdbCompatible = !currentTvdb || !xmlEntry.tvdbId || currentTvdb === xmlEntry.tvdbId
            if (xmlTvdbCompatible && !tvdbSet) {
                const xmlTvdbSegments = BuildOrderedSegmentsFromXml(xmlEntry, 'tvdb', maxRegularEp)
                if (xmlTvdbSegments) {
                    Entry.TvdbSeason = xmlTvdbSegments
                    tvdbFromXml++
                    tvdbSet = true
                }
            }

            const currentTmdb = Entry._meta?.tmdbShowId ?? Entry.TmdbId
            const xmlTmdbCompatible = !currentTmdb || !xmlEntry.tmdbTvId || currentTmdb === xmlEntry.tmdbTvId
            if (xmlTmdbCompatible && xmlEntry.tmdbTvId) {
                const xmlTmdbSegments = BuildOrderedSegmentsFromXml(xmlEntry, 'tmdb', maxRegularEp)
                if (xmlTmdbSegments) {
                    Entry.TmdbSeason = xmlTmdbSegments
                    tmdbFromXml++
                    tmdbSet = true
                }
            }
        }

        const hasFribbTvdb = !tvdbSet && Array.isArray(Entry.TvdbSeason) && Entry.TvdbSeason.length > 0
        const hasFribbTmdb = !tmdbSet && Array.isArray(Entry.TmdbSeason) && Entry.TmdbSeason.length > 0
        if (hasFribbTvdb) tvdbFromFribb++
        if (hasFribbTmdb) tmdbFromFribb++

        const needsTvdb = !tvdbSet && !hasFribbTvdb
        const needsTmdb = !tmdbSet && !hasFribbTmdb

        if (hasAnibridge && (needsTvdb || needsTmdb)) {
            const abSub =
                (Entry.AniListId && anibridgeData[`anilist:${Entry.AniListId}`]) ||
                (Entry.MyAnimeListId && anibridgeData[`mal:${Entry.MyAnimeListId}`]) ||
                (Entry.AniDbId && anibridgeData[`anidb:${Entry.AniDbId}:R`]) ||
                null

            if (abSub) {
                const { tmdbShowId, tmdbSegments, tvdbShowId, tvdbSegments } = ExtractAnibridgeEpisodeSegments(abSub)
                const currentTvdb = Entry._meta?.tvdbShowId ?? Entry.TvdbId
                const abTvdbCompatible = !currentTvdb || !tvdbShowId || currentTvdb === tvdbShowId
                if (needsTvdb && tvdbSegments && abTvdbCompatible) {
                    Entry.TvdbSeason = tvdbSegments
                    tvdbFromAnibridge++
                }

                const currentTmdb = Entry._meta?.tmdbShowId ?? Entry.TmdbId
                const abTmdbCompatible = !currentTmdb || !tmdbShowId || currentTmdb === tmdbShowId
                if (needsTmdb && tmdbSegments && abTmdbCompatible) {
                    Entry.TmdbSeason = tmdbSegments
                    tmdbFromAnibridge++
                }
            }
        }
    }

    console.log(`Ordered season segments updated: TVDB=${tvdbFromAnimap} (animap) + ${tvdbFromXml} (XML) + ${tvdbFromFribb} (Fribb) + ${tvdbFromAnibridge} (AniBridge), TMDB=${tmdbFromXml} (XML) + ${tmdbFromFribb} (Fribb) + ${tmdbFromAnibridge} (AniBridge).`)
}

// --- Ongoing schedule helpers (AnimeSchedules sub.json) ---

/**
 * Collects AniList IDs listed in AnimeSchedules sub.json ({ AniListId, MyAnimeListId, Sub }, skipping trailing LastUpdated).
 */
export function CollectOngoingAniListIds(subList) {
    const ongoingIds = new Set()
    if (!Array.isArray(subList)) return ongoingIds
    for (const Item of subList) {
        if (!Item || typeof Item !== 'object' || 'LastUpdated' in Item) continue
        const alId = ToPositiveInt(Item.AniListId)
        if (alId !== null) ongoingIds.add(alId)
    }
    return ongoingIds
}

export function ApplyOngoingOpenEnds(entries, ongoingAnilistIds) {
    if (!ongoingAnilistIds || ongoingAnilistIds.size === 0) return { matched: 0, tvdbUpdated: 0, tmdbUpdated: 0 }
    let matched = 0
    let tvdbUpdated = 0
    let tmdbUpdated = 0

    for (const Entry of entries) {
        if (Entry.Type === 'Movie') continue
        const alId = ToPositiveInt(Entry.AniListId)
        if (alId === null || !ongoingAnilistIds.has(alId)) continue
        matched++

        if (Array.isArray(Entry.TvdbSeason) && Entry.TvdbSeason.length > 0) {
            const lastIdx = Entry.TvdbSeason.length - 1
            if (Entry.TvdbSeason[lastIdx].End !== null) {
                Entry.TvdbSeason = [
                    ...Entry.TvdbSeason.slice(0, lastIdx),
                    { ...Entry.TvdbSeason[lastIdx], End: null }
                ]
                tvdbUpdated++
            }
        }

        if (Array.isArray(Entry.TmdbSeason) && Entry.TmdbSeason.length > 0) {
            const lastIdx = Entry.TmdbSeason.length - 1
            if (Entry.TmdbSeason[lastIdx].End !== null) {
                Entry.TmdbSeason = [
                    ...Entry.TmdbSeason.slice(0, lastIdx),
                    { ...Entry.TmdbSeason[lastIdx], End: null }
                ]
                tmdbUpdated++
            }
        }
    }

    console.log(`Ongoing schedules matched (AniList ID only): ${matched} entries (TVDB End->null: ${tvdbUpdated}, TMDB End->null: ${tmdbUpdated}).`)
    return { matched, tvdbUpdated, tmdbUpdated }
}

// --- In-memory mapping store & cross-ID deduplication ---

function CreateEmptyRecord() {
    return {
        AniListId: null,
        MyAnimeListId: null,
        AniDbId: null,
        KitsuId: null,
        TmdbId: null,
        TvdbId: null,
        ImdbId: null,
        SimklId: null,
        AnimePlanetId: null,
        AniSearchId: null,
        LiveChartId: null,
        AnimeNewsNetworkId: null,
        AnimeCountdownId: null,
        AnnictId: null,
        TraktId: null,
        ShoboiId: null,
        NotifyId: null,
        HikkaId: null,
        KaizeId: null,
        NautiljonId: null,
        SilverYashaId: null,
        OtakotakuId: null,
        LetterboxdId: null,
        BangumiId: null,
        Type: null,
        TvdbSeason: null,
        TmdbSeason: null,
        _meta: {
            tmdbShowId: null,
            tmdbMovieId: null,
            tvdbShowId: null,
            tvdbMovieId: null,
            fribbType: null
        }
    }
}

/**
 * Holds all mapping records while merging sources and consolidates
 * conflict-free duplicate rows across all unique IDs.
 */
export class MappingStore {
    Entries = []
    Indexes = new Map(UNIQUE_ID_KEYS.map(key => [key, new Map()]))
    SecondaryQueue = []

    QueueSecondary(Candidate) {
        if (!Candidate || Candidate.AniListId !== null || Candidate.MyAnimeListId !== null) return
        if (SECONDARY_UNIQUE_KEYS.some(key => Candidate[key] !== null && Candidate[key] !== undefined)) {
            this.SecondaryQueue.push(Candidate)
        }
    }

    HasConflict(Existing, Candidate) {
        if (Candidate.AniListId !== null && Existing.AniListId !== null && Candidate.AniListId !== Existing.AniListId) {
            return true
        }
        if (Candidate.MyAnimeListId !== null && Existing.MyAnimeListId !== null && Candidate.MyAnimeListId !== Existing.MyAnimeListId) {
            return true
        }
        return false
    }

    FindMatch(Candidate, allowedKeys = CORE_MATCH_KEYS) {
        for (const key of allowedKeys) {
            const val = Candidate[key]
            if (val === null || val === undefined) continue
            const found = this.Indexes.get(key).get(val)
            if (found && !this.HasConflict(found, Candidate)) {
                return found
            }
        }
        return null
    }

    IndexRecord(Record) {
        for (const key of UNIQUE_ID_KEYS) {
            const val = Record[key]
            if (val !== null && val !== undefined) {
                const map = this.Indexes.get(key)
                if (!map.has(val)) {
                    map.set(val, Record)
                }
            }
        }
    }

    Merge(Candidate, { matchKeys = CORE_MATCH_KEYS, createIfMissing = true } = {}) {
        let Target = this.FindMatch(Candidate, matchKeys)
        if (!Target) {
            if (!createIfMissing) return null
            Target = CreateEmptyRecord()
            this.Entries.push(Target)
        }

        const scalarFields = [
            'AniListId',
            'MyAnimeListId',
            'AniDbId',
            'KitsuId',
            'TmdbId',
            'TvdbId',
            'ImdbId',
            'SimklId',
            'AnimePlanetId',
            'AniSearchId',
            'LiveChartId',
            'AnimeNewsNetworkId',
            'AnimeCountdownId',
            'AnnictId',
            'TraktId',
            'ShoboiId',
            'NotifyId',
            'HikkaId',
            'KaizeId',
            'NautiljonId',
            'SilverYashaId',
            'OtakotakuId',
            'LetterboxdId',
            'BangumiId',
            'Type'
        ]

        for (const field of scalarFields) {
            if (Target[field] === null && Candidate[field] !== null && Candidate[field] !== undefined) {
                Target[field] = Candidate[field]
            }
        }

        if (Target.TvdbSeason === null && Candidate.TvdbSeason !== null && Candidate.TvdbSeason !== undefined) {
            Target.TvdbSeason = Candidate.TvdbSeason
        }
        if (Target.TmdbSeason === null && Candidate.TmdbSeason !== null && Candidate.TmdbSeason !== undefined) {
            Target.TmdbSeason = Candidate.TmdbSeason
        }

        if (Candidate._meta) {
            for (const mk of ['tmdbShowId', 'tmdbMovieId', 'tvdbShowId', 'tvdbMovieId', 'fribbType']) {
                if (Target._meta[mk] === null && Candidate._meta[mk] !== null && Candidate._meta[mk] !== undefined) {
                    Target._meta[mk] = Candidate._meta[mk]
                }
            }
        }

        this.IndexRecord(Target)
        return Target
    }

    /**
     * Merges stranded conflict-free records that share AniListId or MyAnimeListId only.
     */
    Consolidate() {
        const countFields = rec => {
            let score = 0
            for (const key of Object.keys(rec)) {
                if (key === '_meta') continue
                if (rec[key] !== null && rec[key] !== undefined) score++
            }
            return score
        }

        const mergeInto = (keep, drop) => {
            for (const field of Object.keys(keep)) {
                if (field === '_meta') continue
                if (keep[field] === null && drop[field] !== null && drop[field] !== undefined) {
                    keep[field] = drop[field]
                }
            }
            if (drop._meta) {
                for (const mk of ['tmdbShowId', 'tmdbMovieId', 'tvdbShowId', 'tvdbMovieId', 'fribbType']) {
                    if (keep._meta[mk] === null && drop._meta[mk] !== null && drop._meta[mk] !== undefined) {
                        keep._meta[mk] = drop._meta[mk]
                    }
                }
            }
        }

        const removed = new Set()
        let mergedCount = 0
        let passMerged = true

        while (passMerged) {
            passMerged = false
            const indicesByKeyVal = new Map(CORE_MATCH_KEYS.map(k => [k, new Map()]))
            const addIdx = (rec, idx) => {
                for (const key of CORE_MATCH_KEYS) {
                    const val = rec[key]
                    if (val === null || val === undefined) continue
                    const map = indicesByKeyVal.get(key)
                    let list = map.get(val)
                    if (!list) {
                        list = []
                        map.set(val, list)
                    }
                    if (!list.includes(idx)) list.push(idx)
                }
            }

            for (let i = 0; i < this.Entries.length; i++) {
                if (removed.has(i)) continue
                const rec = this.Entries[i]
                let targetIdx = null

                for (const key of CORE_MATCH_KEYS) {
                    const val = rec[key]
                    if (val === null || val === undefined) continue
                    const existingList = indicesByKeyVal.get(key).get(val)
                    if (!existingList) continue
                    for (const existingIdx of existingList) {
                        if (existingIdx !== i && !removed.has(existingIdx) && !this.HasConflict(this.Entries[existingIdx], rec)) {
                            targetIdx = existingIdx
                            break
                        }
                    }
                    if (targetIdx !== null) break
                }

                if (targetIdx !== null) {
                    const a = this.Entries[targetIdx]
                    const b = rec
                    if (countFields(b) > countFields(a)) {
                        mergeInto(b, a)
                        removed.add(targetIdx)
                        addIdx(b, i)
                    } else {
                        mergeInto(a, b)
                        removed.add(i)
                        addIdx(a, targetIdx)
                    }
                    mergedCount++
                    passMerged = true
                    continue
                }

                addIdx(rec, i)
            }
        }

        if (mergedCount > 0) {
            this.Entries = this.Entries.filter((_, idx) => !removed.has(idx))
            this.Indexes = new Map(UNIQUE_ID_KEYS.map(key => [key, new Map()]))
            for (const rec of this.Entries) {
                this.IndexRecord(rec)
            }
        }

        return mergedCount
    }

    /**
     * Safely enriches existing AniList/MAL entries using queued records that have
     * neither AniListId nor MyAnimeListId. Matches across all 17 secondary unique
     * IDs (never show-level IDs) only when a value belongs to strictly 1 entry
     * and all matching IDs agree on the exact same row (createIfMissing: false).
     */
    EnrichBySecondaryIds() {
        if (this.SecondaryQueue.length === 0) {
            return { enrichedEntries: 0, filledFields: 0, skipped: 0 }
        }

        const uniqueMap = new Map(SECONDARY_UNIQUE_KEYS.map(k => [k, new Map()]))
        const countsMap = new Map(SECONDARY_UNIQUE_KEYS.map(k => [k, new Map()]))
        for (const rec of this.Entries) {
            for (const key of SECONDARY_UNIQUE_KEYS) {
                const val = rec[key]
                if (val === null || val === undefined) continue
                const cMap = countsMap.get(key)
                const count = (cMap.get(val) || 0) + 1
                cMap.set(val, count)
                if (count === 1) {
                    uniqueMap.get(key).set(val, rec)
                } else {
                    uniqueMap.get(key).delete(val)
                }
            }
        }

        const fillFields = [
            ...SECONDARY_UNIQUE_KEYS,
            'TmdbId',
            'TvdbId',
            'ImdbId',
            'TraktId',
            'ShoboiId'
        ]

        const enrichedSet = new Set()
        let filledFields = 0
        let skipped = 0

        for (const cand of this.SecondaryQueue) {
            if (cand.AniListId !== null || cand.MyAnimeListId !== null) continue

            const matchedTargets = new Set()
            let ambiguous = false

            for (const key of SECONDARY_UNIQUE_KEYS) {
                const val = cand[key]
                if (val === null || val === undefined) continue
                const count = countsMap.get(key).get(val) || 0
                if (count > 1) {
                    ambiguous = true
                    break
                }
                if (count === 1) {
                    matchedTargets.add(uniqueMap.get(key).get(val))
                }
            }

            if (ambiguous || matchedTargets.size !== 1) {
                if (ambiguous || matchedTargets.size > 1) skipped++
                continue
            }

            const target = matchedTargets.values().next().value
            let changedHere = 0
            for (const field of fillFields) {
                if (target[field] === null && cand[field] !== null && cand[field] !== undefined) {
                    target[field] = cand[field]
                    changedHere++
                }
            }
            if (cand._meta && target._meta) {
                for (const mk of ['tmdbShowId', 'tmdbMovieId', 'tvdbShowId', 'tvdbMovieId', 'fribbType']) {
                    if (target._meta[mk] === null && cand._meta[mk] !== null && cand._meta[mk] !== undefined) {
                        target._meta[mk] = cand._meta[mk]
                    }
                }
            }

            if (changedHere > 0) {
                enrichedSet.add(target)
                filledFields += changedHere
                for (const key of SECONDARY_UNIQUE_KEYS) {
                    const val = target[key]
                    if (val === null || val === undefined) continue
                    const cMap = countsMap.get(key)
                    if (!cMap.has(val)) {
                        cMap.set(val, 1)
                        uniqueMap.get(key).set(val, target)
                    }
                }
            }
        }

        if (filledFields > 0) {
            RebuildStoreIndexes(this)
        }
        this.SecondaryQueue = []

        console.log(`Secondary-ID enrichment (no AL/MAL in source): enriched ${enrichedSet.size} entries (+${filledFields} missing fields), skipped ${skipped} ambiguous/conflicting candidates.`)
        return { enrichedEntries: enrichedSet.size, filledFields, skipped }
    }
}

// --- Upstream source processors (merged in priority order) ---

function BuildFribbOffsetMap(fribbList, idExtractor, seasonExtractor, offsetExtractor) {
    const groups = new Map()

    for (let i = 0; i < fribbList.length; i++) {
        const Item = fribbList[i]
        const mediaId = idExtractor(Item)
        const seasonNum = seasonExtractor(Item)
        if (mediaId === null || seasonNum === null) continue
        const groupKey = `${mediaId}:${seasonNum}`
        if (!groups.has(groupKey)) groups.set(groupKey, [])
        groups.get(groupKey).push({
            index: i,
            season: seasonNum,
            rawOffset: offsetExtractor(Item)
        })
    }

    const resultByIndex = new Map()
    for (const items of groups.values()) {
        const hasAnyOffset = items.some(x => x.rawOffset !== null)
        if (!hasAnyOffset) {
            for (const x of items) {
                resultByIndex.set(x.index, [{ Season: x.season, Start: null, End: null }])
            }
            continue
        }

        const withEffective = items
            .map(x => ({ ...x, effectiveOffset: x.rawOffset ?? 0 }))
            .sort((a, b) => a.effectiveOffset - b.effectiveOffset)

        for (let idx = 0; idx < withEffective.length; idx++) {
            const current = withEffective[idx]
            const start = current.effectiveOffset + 1
            let end = null
            for (let nextIdx = idx + 1; nextIdx < withEffective.length; nextIdx++) {
                if (withEffective[nextIdx].effectiveOffset > current.effectiveOffset) {
                    end = withEffective[nextIdx].effectiveOffset
                    break
                }
            }
            resultByIndex.set(current.index, [{ Season: current.season, Start: start, End: end }])
        }
    }

    return resultByIndex
}

function ExtractFribbTmdbId(Item) {
    const tmdbObj = Item?.themoviedb_id
    if (!tmdbObj || typeof tmdbObj !== 'object') return null
    if (tmdbObj.tv !== undefined && tmdbObj.tv !== null) {
        return ToPositiveInt(Array.isArray(tmdbObj.tv) ? tmdbObj.tv[0] : tmdbObj.tv)
    }
    if (tmdbObj.movie !== undefined && tmdbObj.movie !== null) {
        return ToPositiveInt(Array.isArray(tmdbObj.movie) ? tmdbObj.movie[0] : tmdbObj.movie)
    }
    return null
}

function ExtractFribbImdbId(Item) {
    if (Array.isArray(Item?.imdb_id)) return ToNonEmptyString(Item.imdb_id[0])
    return ToNonEmptyString(Item?.imdb_id)
}

function ExtractNonNegativeInt(value) {
    if (value === null || value === undefined || value === '') return null
    const num = Number(value)
    return Number.isInteger(num) && num >= 0 ? num : null
}

/**
 * Merges Fribb anime-lists IDs, types, and fallback season offsets.
 */
export function ProcessFribbMappings(Store, fribbList) {
    const tvdbSeasonByIndex = BuildFribbOffsetMap(
        fribbList,
        Item => ToPositiveInt(Item.tvdb_id),
        Item => ExtractNonNegativeInt(Item.season?.tvdb),
        Item => ExtractNonNegativeInt(Item.episode_offset?.tvdb)
    )

    const tmdbSeasonByIndex = BuildFribbOffsetMap(
        fribbList,
        Item => ExtractFribbTmdbId(Item),
        Item => ExtractNonNegativeInt(Item.season?.tmdb),
        Item => ExtractNonNegativeInt(Item.episode_offset?.tmdb)
    )

    for (let i = 0; i < fribbList.length; i++) {
        const Item = fribbList[i]
        const Candidate = CreateEmptyRecord()
        Candidate.AniListId = ToPositiveInt(Item.anilist_id)
        Candidate.MyAnimeListId = ToPositiveInt(Item.mal_id)
        Candidate.AniDbId = ToPositiveInt(Item.anidb_id)
        Candidate.KitsuId = ToPositiveInt(Item.kitsu_id)
        Candidate.TmdbId = ExtractFribbTmdbId(Item)
        Candidate.TvdbId = ToPositiveInt(Item.tvdb_id)
        Candidate.ImdbId = ExtractFribbImdbId(Item)
        Candidate.SimklId = ToPositiveInt(Item.simkl_id)
        Candidate.AnimePlanetId = ToNonEmptyString(Item['anime-planet_id'])
        Candidate.AniSearchId = ToPositiveInt(Item.anisearch_id)
        Candidate.LiveChartId = ToPositiveInt(Item.livechart_id)
        Candidate.AnimeNewsNetworkId = ToPositiveInt(Item.animenewsnetwork_id)
        Candidate.AnimeCountdownId = ToPositiveInt(Item.animecountdown_id)
        Candidate._meta.fribbType = NormalizeType(Item.type)
        Candidate.TvdbSeason = tvdbSeasonByIndex.get(i) ?? null
        Candidate.TmdbSeason = tmdbSeasonByIndex.get(i) ?? null

        if (Item.themoviedb_id?.movie !== undefined) {
            Candidate._meta.tmdbMovieId = Candidate.TmdbId
        } else if (Item.themoviedb_id?.tv !== undefined) {
            Candidate._meta.tmdbShowId = Candidate.TmdbId
        }

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) {
            Store.QueueSecondary(Candidate)
            continue
        }

        Store.Merge(Candidate, { matchKeys: CORE_MATCH_KEYS })
    }
}

/**
 * Merges extra cross-platform IDs from AnimeAPI.
 */
export function ProcessAnimeApiMappings(Store, apiList) {
    for (const Item of apiList) {
        const Candidate = CreateEmptyRecord()
        Candidate.AniListId = ToPositiveInt(Item.anilist)
        Candidate.MyAnimeListId = ToPositiveInt(Item.myanimelist)
        Candidate.AniDbId = ToPositiveInt(Item.anidb)
        Candidate.KitsuId = ToPositiveInt(Item.kitsu)
        Candidate.TmdbId = ToPositiveInt(Item.themoviedb)
        Candidate.TvdbId = ToPositiveInt(Item.thetvdb)
        Candidate.ImdbId = ToNonEmptyString(Item.imdb)
        Candidate.SimklId = ToPositiveInt(Item.simkl)
        Candidate.AnimePlanetId = ToNonEmptyString(Item.animeplanet)
        Candidate.AniSearchId = ToPositiveInt(Item.anisearch)
        Candidate.LiveChartId = ToPositiveInt(Item.livechart)
        Candidate.AnimeNewsNetworkId = ToPositiveInt(Item.animenewsnetwork)
        Candidate.AnnictId = ToPositiveInt(Item.annict)
        Candidate.TraktId = ToPositiveInt(Item.trakt)
        Candidate.ShoboiId = ToPositiveInt(Item.shoboi)
        Candidate.NotifyId = ToNonEmptyString(Item.notify)
        Candidate.HikkaId = ToNonEmptyString(Item.hikka)
        Candidate.KaizeId = ToPositiveInt(Item.kaize_id)
        Candidate.NautiljonId = ToPositiveInt(Item.nautiljon_id)
        Candidate.SilverYashaId = ToPositiveInt(Item.silveryasha)
        Candidate.OtakotakuId = ToPositiveInt(Item.otakotaku)
        Candidate.LetterboxdId = ToPositiveInt(Item.letterboxd_uid)

        if (Item.themoviedb_type === 'movie') {
            Candidate._meta.tmdbMovieId = Candidate.TmdbId
        } else if (Item.themoviedb_type === 'tv') {
            Candidate._meta.tmdbShowId = Candidate.TmdbId
        }

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) {
            Store.QueueSecondary(Candidate)
            continue
        }

        Store.Merge(Candidate, { matchKeys: CORE_MATCH_KEYS })
    }
}

/**
 * Merges missing AniList, MyAnimeList, Annict, and Shoboi ID bridges from ARM.
 */
export function ProcessArmMappings(Store, armList) {
    if (!Array.isArray(armList)) return

    for (const Item of armList) {
        const Candidate = CreateEmptyRecord()
        Candidate.AniListId = ToPositiveInt(Item.anilist_id)
        Candidate.MyAnimeListId = ToPositiveInt(Item.mal_id)
        Candidate.AnnictId = ToPositiveInt(Item.annict_id)
        Candidate.ShoboiId = ToPositiveInt(Item.syobocal_tid)

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) continue

        Store.Merge(Candidate, { matchKeys: ['AniListId', 'MyAnimeListId'] })
    }
}

/**
 * Fills missing existing IDs from Kometa Anime-IDs without adding new entries.
 */
export function ProcessKometaMappings(Store, kometaData) {
    if (!kometaData || typeof kometaData !== 'object') return

    for (const [anidbStr, Item] of Object.entries(kometaData)) {
        if (!Item || typeof Item !== 'object') continue
        const Candidate = CreateEmptyRecord()
        Candidate.AniDbId = ToPositiveInt(anidbStr)
        Candidate.AniListId = ToPositiveInt(Item.anilist_id)
        Candidate.MyAnimeListId = ToPositiveInt(Item.mal_id)
        Candidate.TvdbId = ToPositiveInt(Item.tvdb_id)
        Candidate.ImdbId = ToNonEmptyString(Item.imdb_id)

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) {
            Store.QueueSecondary(Candidate)
            continue
        }

        Store.Merge(Candidate, {
            matchKeys: CORE_MATCH_KEYS,
            createIfMissing: false
        })
    }
}

/**
 * Adds numeric BangumiId and fills missing AniList, MAL, AniDB, and TMDB IDs
 * on existing entries from bangumi-data (no links or streaming IDs).
 */
export function ProcessBangumiDataMappings(Store, bangumiData) {
    const items = Array.isArray(bangumiData?.items) ? bangumiData.items : null
    if (!items) return

    for (const Item of items) {
        if (!Item || !Array.isArray(Item.sites)) continue
        const Candidate = CreateEmptyRecord()
        for (const siteEntry of Item.sites) {
            if (!siteEntry || !siteEntry.site) continue
            if (siteEntry.site === 'bangumi') {
                Candidate.BangumiId = ToPositiveInt(siteEntry.id)
            } else if (siteEntry.site === 'aniList') {
                Candidate.AniListId = ToPositiveInt(siteEntry.id)
            } else if (siteEntry.site === 'mal') {
                Candidate.MyAnimeListId = ToPositiveInt(siteEntry.id)
            } else if (siteEntry.site === 'anidb') {
                Candidate.AniDbId = ToPositiveInt(siteEntry.id)
            } else if (siteEntry.site === 'tmdb' && typeof siteEntry.id === 'string') {
                const match = siteEntry.id.match(/^(tv|movie)\/(\d+)$/)
                if (match) {
                    const num = ToPositiveInt(match[2])
                    if (num !== null) {
                        Candidate.TmdbId = num
                        if (match[1] === 'tv') Candidate._meta.tmdbShowId = num
                        else Candidate._meta.tmdbMovieId = num
                    }
                }
            }
        }

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) {
            Store.QueueSecondary(Candidate)
            continue
        }

        Store.Merge(Candidate, {
            matchKeys: CORE_MATCH_KEYS,
            createIfMissing: false
        })
    }
}

// --- Existing cache loading & type API fallbacks (AniList -> MyAnimeList) ---

async function LoadExistingMappings(filePath = MAPPINGS_PATH) {
    let raw = null

    if (fs.existsSync(filePath)) {
        try {
            raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        } catch (error) {
            console.warn(`Failed reading local cache at ${filePath}: ${error.message}`)
        }
    }

    if (!Array.isArray(raw) && process.env.GITHUB_ACTIONS !== 'true') {
        try {
            console.log(`Checking existing mappings from raw URL ${RAW_MAPPINGS_URL}...`)
            const res = await fetch(RAW_MAPPINGS_URL)
            if (res.ok) {
                raw = await res.json()
            } else {
                console.log(`Raw URL returned HTTP ${res.status}; starting fresh.`)
            }
        } catch (error) {
            console.warn(`Failed fetching raw URL ${RAW_MAPPINGS_URL}: ${error.message}`)
        }
    }

    if (!Array.isArray(raw)) return { previousEntries: [], cachedTypeIndexes: new Map() }

    const previousEntries = raw.filter(Item => Item && typeof Item === 'object' && !('LastUpdated' in Item))
    const cachedTypeIndexes = new Map(UNIQUE_ID_KEYS.map(key => [key, new Map()]))

    for (const Entry of previousEntries) {
        const normalizedType = NormalizeType(Entry.Type)
        if (!normalizedType) continue
        const cachedItem = {
            type: normalizedType,
            al: Entry.AniListId ?? null,
            mal: Entry.MyAnimeListId ?? null
        }
        for (const key of UNIQUE_ID_KEYS) {
            const val = Entry[key]
            if (val === null || val === undefined) continue
            const map = cachedTypeIndexes.get(key)
            if (!map.has(val)) map.set(val, [])
            map.get(val).push(cachedItem)
        }
    }

    return { previousEntries, cachedTypeIndexes }
}

async function LoadExistingTracks(filePath = TRACKS_PATH) {
    if (fs.existsSync(filePath)) {
        try {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'))
        } catch {
            // Fall through if unreadable
        }
    }
    if (process.env.GITHUB_ACTIONS !== 'true') {
        try {
            const res = await fetch(RAW_TRACKS_URL)
            if (res.ok) return await res.json()
        } catch {
            // Ignore if not available yet
        }
    }
    return null
}

function ApplyCachedTypes(entries, cachedTypeIndexes) {
    let cacheHits = 0
    for (const Entry of entries) {
        if (Entry.Type !== null) continue
        for (const key of UNIQUE_ID_KEYS) {
            const val = Entry[key]
            if (val === null || val === undefined) continue
            const candidates = cachedTypeIndexes.get(key)?.get(val)
            if (!candidates) continue
            const match = candidates.find(c => {
                if (Entry.AniListId !== null && c.al !== null && Entry.AniListId !== c.al) return false
                if (Entry.MyAnimeListId !== null && c.mal !== null && Entry.MyAnimeListId !== c.mal) return false
                return true
            })
            if (match) {
                Entry.Type = match.type
                cacheHits++
                break
            }
        }
    }
    return cacheHits
}

function ParseRetryWaitMs(headers, attempt, fallbackSec = 60) {
    const retryAfter = headers?.get('retry-after')
    if (retryAfter) {
        const seconds = Number(retryAfter)
        if (Number.isFinite(seconds) && seconds > 0) return (seconds + 1) * 1_000
        const dateMs = Date.parse(retryAfter)
        if (Number.isFinite(dateMs) && dateMs > Date.now()) return (dateMs - Date.now()) + 1_000
    }
    const reset = Number(headers?.get('x-ratelimit-reset'))
    if (Number.isFinite(reset) && reset > 0) {
        const resetMs = reset > 1e12 ? reset : reset * 1_000
        if (resetMs > Date.now()) return Math.min((resetMs - Date.now()) + 1_000, 120_000)
    }
    return Math.min(fallbackSec * (2 ** attempt), 120) * 1_000
}

const ANILIST_GRAPHQL_ENDPOINTS = [
    {
        name: 'AniList',
        url: 'https://graphql.anilist.co',
        maxPerMinute: 30,
        minTimeMs: 2_000,
        maxConcurrent: 1,
        useAuth: true
    },
    {
        name: 'Taizen',
        url: 'https://taizen.moe/api/graphql',
        maxPerMinute: 120,
        minTimeMs: 500,
        maxConcurrent: 2,
        useAuth: false
    }
]

function CreateRateLimiter(maxPerMinute, minTimeMs, maxConcurrent = 1) {
    const limiter = new Bottleneck({
        reservoir: maxPerMinute,
        reservoirRefreshAmount: maxPerMinute,
        reservoirRefreshInterval: 60 * 1_000,
        maxConcurrent,
        minTime: minTimeMs
    })

    let pausePromise = null
    let pausedUntil = 0
    const pause = ms => {
        const safeMs = Math.max(0, Number(ms) || 0)
        if (safeMs === 0) return Promise.resolve()
        const until = Date.now() + safeMs
        if (until <= pausedUntil && pausePromise) return pausePromise
        pausedUntil = until
        const current = delay(safeMs).then(() => {
            if (pausePromise === current) {
                pausePromise = null
                pausedUntil = 0
            }
        })
        pausePromise = current
        return current
    }

    return {
        limiter,
        pause,
        getPause: () => (pausePromise && Date.now() < pausedUntil ? pausePromise : null),
        getRemainingWaitMs: () => Math.max(0, pausedUntil - Date.now())
    }
}

function CreateAniListRateLimiter() {
    // Combined pool: AniList (30/min, 1 req/2s) + Taizen (120/min, 2 req/s) = 150 req/min
    return ANILIST_GRAPHQL_ENDPOINTS.map(ep => ({
        ...ep,
        ...CreateRateLimiter(ep.maxPerMinute, ep.minTimeMs, ep.maxConcurrent),
        inFlight: 0
    }))
}

async function ExecuteGraphQlBatchOnEndpoint(ep, job, maxRetries = 5) {
    const isMalMode = job.mode === 'idMal'
    const label = isMalMode ? 'idMal_in' : 'id_in'
    const query = isMalMode
        ? `query($ids: [Int]) { Page(page: 1, perPage: 50) { media(idMal_in: $ids, type: ANIME) { id idMal format } } }`
        : `query($ids: [Int]) { Page(page: 1, perPage: 50) { media(id_in: $ids, type: ANIME) { id idMal format } } }`

    ep.inFlight++
    try {
        const res = await ep.limiter.schedule(async () => {
            const activePause = ep.getPause()
            if (activePause) await activePause
            const headers = {
                'Content-Type': 'application/json',
                Accept: 'application/json'
            }
            if (ep.useAuth) {
                const anilistToken = process.env.ANILIST_TOKEN?.trim()
                if (anilistToken && anilistToken.length > 20) {
                    headers.Authorization = `Bearer ${anilistToken}`
                }
            }
            return fetch(ep.url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ query, variables: { ids: job.ids } }),
                signal: AbortSignal.timeout(30_000)
            })
        })

        if (res.status === 429 || res.status >= 500) {
            const waitMs = ParseRetryWaitMs(res.headers, job.attempts, 60)
            if (res.status === 429) ep.pause(waitMs)
            const retryable = job.attempts < maxRetries
            console.warn(`(${ep.name} ${label}) Rate/server limit ${res.status} on batch ${job.batchNum}/${job.totalBatches}. Pausing ${ep.name} ${Math.ceil(waitMs / 1_000)}s${retryable ? ' and re-queueing batch' : ''}.`)
            return { mediaList: [], ok: false, retry: retryable }
        }

        if (!res.ok) {
            const retryable = job.attempts < maxRetries
            console.warn(`(${ep.name} ${label}) Batch ${job.batchNum}/${job.totalBatches} returned HTTP ${res.status}${retryable ? '; re-queueing' : ''}.`)
            return { mediaList: [], ok: false, retry: retryable }
        }

        const remaining = res.headers.get('x-ratelimit-remaining')
        if (remaining === '0') {
            const waitMs = ParseRetryWaitMs(res.headers, 0, 60)
            console.warn(`(${ep.name} ${label}) Rate limit bucket empty. Pausing ${ep.name} ${Math.ceil(waitMs / 1_000)}s...`)
            ep.pause(waitMs)
        }

        const json = await res.json()
        if (json?.errors && !json?.data?.Page?.media) {
            const retryable = job.attempts < maxRetries
            if (retryable) {
                ep.pause(Math.min(2 * (2 ** job.attempts), 30) * 1_000)
            }
            return { mediaList: [], ok: false, retry: retryable }
        }

        const ok = !json?.errors && Array.isArray(json?.data?.Page?.media)
        return { mediaList: json?.data?.Page?.media || [], ok, retry: false }
    } catch (error) {
        const waitMs = Math.min(2 * (2 ** job.attempts), 30) * 1_000
        const retryable = job.attempts < maxRetries
        console.warn(`(${ep.name} ${label}) Network error on batch ${job.batchNum}/${job.totalBatches}: ${error.message}.${retryable ? ' Re-queueing...' : ''}`)
        ep.pause(waitMs)
        return { mediaList: [], ok: false, retry: retryable }
    } finally {
        ep.inFlight--
    }
}

/**
 * Shared live pull-queue for AniList (30/min, 1 req/2s) + Taizen (120/min, 2 req/s).
 * Each worker waits until its own endpoint is free, THEN grabs the next batch from the
 * shared queue so both run simultaneously and a paused endpoint never blocks batches.
 */
export async function FetchAniListAndTaizenPool(rawAniListIds = [], rawMalIds = [], sharedPool = null, outMissingAlIds = null) {
    const anilistIds = [...new Set((rawAniListIds || []).map(ToPositiveInt).filter(id => id !== null))]
    const malIds = [...new Set((rawMalIds || []).map(ToPositiveInt).filter(id => id !== null))]
    const anilistById = new Map()
    const anilistByMal = new Map()

    const pool = Array.isArray(sharedPool) ? sharedPool : CreateAniListRateLimiter()
    const batchSize = 50
    const queue = []
    let batchSeq = 0

    for (let i = 0; i < anilistIds.length; i += batchSize) {
        queue.push({ mode: 'id', ids: anilistIds.slice(i, i + batchSize), batchNum: ++batchSeq, attempts: 0 })
    }
    for (let i = 0; i < malIds.length; i += batchSize) {
        queue.push({ mode: 'idMal', ids: malIds.slice(i, i + batchSize), batchNum: ++batchSeq, attempts: 0 })
    }

    const totalBatches = queue.length
    if (!totalBatches) {
        return { anilistById, anilistByMal }
    }

    for (const job of queue) job.totalBatches = totalBatches
    console.log(`Looking up ${anilistIds.length} id_in + ${malIds.length} idMal_in entries on shared AniList + Taizen live queue (${totalBatches} batches, 50/batch)...`)

    const handledBy = Object.fromEntries(pool.map(ep => [ep.name, 0]))
    let activeInFlight = 0

    const runEndpointWorker = async ep => {
        while (queue.length > 0 || activeInFlight > 0) {
            if (queue.length === 0) {
                await delay(50)
                continue
            }

            // Wait out any active endpoint pause BEFORE popping a batch so the other endpoint grabs it.
            const activePause = ep.getPause()
            if (activePause) {
                await activePause
                continue
            }

            // Check reservoir / spacing slot via Bottleneck by reserving only after a job exists.
            const job = queue.shift()
            if (!job) continue

            activeInFlight++
            try {
                const { mediaList, ok, retry } = await ExecuteGraphQlBatchOnEndpoint(ep, job)
                if (retry) {
                    job.attempts++
                    queue.unshift(job)
                    continue
                }

                handledBy[ep.name] = (handledBy[ep.name] || 0) + 1
                const isMalMode = job.mode === 'idMal'
                const targetMap = isMalMode ? anilistByMal : anilistById
                const foundInBatch = new Set()

                for (const m of mediaList) {
                    const id = ToPositiveInt(m?.id)
                    if (id === null) continue
                    const idMal = ToPositiveInt(m?.idMal)
                    const format = NormalizeType(m?.format)
                    const key = isMalMode ? idMal : id
                    if (key !== null) {
                        foundInBatch.add(key)
                        if (!targetMap.has(key)) {
                            targetMap.set(key, { id, idMal, format })
                        }
                    }
                }

                if (!isMalMode && ok && outMissingAlIds) {
                    for (const queriedId of job.ids) {
                        if (!foundInBatch.has(queriedId)) outMissingAlIds.add(queriedId)
                    }
                }
            } finally {
                activeInFlight--
            }
        }
    }

    const workerPromises = []
    for (const ep of pool) {
        for (let w = 0; w < ep.maxConcurrent; w++) {
            workerPromises.push(runEndpointWorker(ep))
        }
    }
    await Promise.all(workerPromises)

    if (outMissingAlIds) {
        for (const id of anilistById.keys()) outMissingAlIds.delete(id)
    }

    const summary = pool.map(ep => `${ep.name}=${handledBy[ep.name] || 0} batches`).join(', ')
    console.log(`(AniList + Taizen live queue) Resolved ${anilistById.size} id_in + ${anilistByMal.size} idMal_in entries (${summary}).`)
    return { anilistById, anilistByMal }
}

export async function FetchAniListMediaByIds(anilistIds, sharedPool, outMissingIds = null) {
    const { anilistById } = await FetchAniListAndTaizenPool(anilistIds, [], sharedPool, outMissingIds)
    return anilistById
}

export async function FetchAniListMediaByMalIds(malIds, sharedPool) {
    const { anilistByMal } = await FetchAniListAndTaizenPool([], malIds, sharedPool, null)
    return anilistByMal
}

/**
 * Safely fills missing MyAnimeListId / AniListId from AniList+Taizen responses
 * without overwriting existing values or introducing conflicting duplicate pairs.
 */
export function BackfillCoreIdsFromMedia(Store, anilistById, anilistByMal) {
    const existingByAl = new Map()
    const existingByMal = new Map()
    for (const rec of Store.Entries) {
        if (rec.AniListId !== null) {
            if (!existingByAl.has(rec.AniListId)) existingByAl.set(rec.AniListId, [])
            existingByAl.get(rec.AniListId).push(rec)
        }
        if (rec.MyAnimeListId !== null) {
            if (!existingByMal.has(rec.MyAnimeListId)) existingByMal.set(rec.MyAnimeListId, [])
            existingByMal.get(rec.MyAnimeListId).push(rec)
        }
    }

    let filledMal = 0
    let filledAl = 0

    for (const rec of Store.Entries) {
        if (rec.AniListId !== null && rec.MyAnimeListId === null) {
            const foundMal = anilistById?.get(rec.AniListId)?.idMal ?? null
            if (foundMal !== null) {
                const owners = existingByMal.get(foundMal) || []
                const hasConflict = owners.some(o => o !== rec && o.AniListId !== null && o.AniListId !== rec.AniListId)
                if (!hasConflict) {
                    rec.MyAnimeListId = foundMal
                    if (!existingByMal.has(foundMal)) existingByMal.set(foundMal, [])
                    existingByMal.get(foundMal).push(rec)
                    filledMal++
                }
            }
        } else if (rec.MyAnimeListId !== null && rec.AniListId === null) {
            const foundAl = anilistByMal?.get(rec.MyAnimeListId)?.id ?? null
            if (foundAl !== null) {
                const owners = existingByAl.get(foundAl) || []
                const hasConflict = owners.some(o => o !== rec && o.MyAnimeListId !== null && o.MyAnimeListId !== rec.MyAnimeListId)
                if (!hasConflict) {
                    rec.AniListId = foundAl
                    if (!existingByAl.has(foundAl)) existingByAl.set(foundAl, [])
                    existingByAl.get(foundAl).push(rec)
                    filledAl++
                }
            }
        }
    }

    let mergedAfterBackfill = 0
    if (filledMal > 0 || filledAl > 0) {
        RebuildStoreIndexes(Store)
        mergedAfterBackfill = Store.Consolidate()
    }

    console.log(`Core ID backfill (AniList + Taizen): +${filledMal} MyAnimeListId, +${filledAl} AniListId, consolidated ${mergedAfterBackfill} newly matched rows.`)
    return { filledMal, filledAl, mergedAfterBackfill }
}

// --- Duplicate ID prevention (AniList/MAL hybrid, AniDB type-aware, 1-to-1 unique IDs) ---

function CountFilledFields(rec) {
    let score = 0
    for (const key of Object.keys(rec)) {
        if (key === '_meta') continue
        if (rec[key] !== null && rec[key] !== undefined) score++
    }
    return score
}

function RebuildStoreIndexes(Store) {
    Store.Indexes = new Map(UNIQUE_ID_KEYS.map(key => [key, new Map()]))
    for (const rec of Store.Entries) {
        Store.IndexRecord(rec)
    }
}

function CopyMissingFields(target, source) {
    for (const field of Object.keys(target)) {
        if (field === '_meta') continue
        if (target[field] === null && source[field] !== null && source[field] !== undefined) {
            target[field] = source[field]
        }
    }
    if (source._meta && target._meta) {
        for (const mk of ['tmdbShowId', 'tmdbMovieId', 'tvdbShowId', 'tvdbMovieId', 'fribbType']) {
            if (target._meta[mk] === null && source._meta[mk] !== null && source._meta[mk] !== undefined) {
                target._meta[mk] = source._meta[mk]
            }
        }
    }
}

/**
 * Collects all AniListId and MyAnimeListId values that appear in duplicate
 * AniListId or MyAnimeListId rows so they can be verified in one batched pass.
 */
export function CollectDuplicateCoreIds(entries) {
    const alCounts = new Map()
    const malCounts = new Map()

    for (const Entry of entries) {
        if (Entry.AniListId !== null) alCounts.set(Entry.AniListId, (alCounts.get(Entry.AniListId) || 0) + 1)
        if (Entry.MyAnimeListId !== null) malCounts.set(Entry.MyAnimeListId, (malCounts.get(Entry.MyAnimeListId) || 0) + 1)
    }

    const dupAlIds = new Set()
    const dupMalIds = new Set()

    for (const Entry of entries) {
        const isDupAl = Entry.AniListId !== null && alCounts.get(Entry.AniListId) > 1
        const isDupMal = Entry.MyAnimeListId !== null && malCounts.get(Entry.MyAnimeListId) > 1
        if (isDupAl || isDupMal) {
            if (Entry.AniListId !== null) dupAlIds.add(Entry.AniListId)
            if (Entry.MyAnimeListId !== null) dupMalIds.add(Entry.MyAnimeListId)
        }
    }

    return {
        anilistIds: [...dupAlIds],
        malIds: [...dupMalIds]
    }
}

/**
 * Hybrid duplicate resolver for the two core priority IDs (AniListId & MyAnimeListId).
 * Keeps rows that match AniList's official id <-> idMal mapping first; falls back to
 * keeping the top (richest, earliest) row and removes extra duplicate rows.
 */
export function ResolveAniListMalDuplicates(Store, anilistById = new Map(), anilistByMal = new Map()) {
    const getVerification = rec => {
        const al = rec.AniListId
        const mal = rec.MyAnimeListId
        if (al === null || mal === null) return 'unknown'

        const byAl = anilistById.get(al)
        const byMal = anilistByMal.get(mal)

        const confirmedMatch = (byAl && byAl.idMal === mal) || (byMal && byMal.id === al)
        if (confirmedMatch) return 'match'

        const confirmedMismatch =
            (byAl && byAl.idMal !== null && byAl.idMal !== mal) ||
            (byMal && byMal.id !== null && byMal.id !== al)
        if (confirmedMismatch) return 'mismatch'

        return 'unknown'
    }

    const scoreRow = (rec, idx) => {
        const status = getVerification(rec)
        const statusScore = status === 'match' ? 10_000 : status === 'mismatch' ? -5_000 : 0
        return { status, statusScore, fields: CountFilledFields(rec), idx }
    }

    const removed = new Set()
    let resolvedGroups = 0
    let officialPicked = 0
    let fallbackPicked = 0

    for (const key of ['AniListId', 'MyAnimeListId']) {
        const groups = new Map()
        for (let i = 0; i < Store.Entries.length; i++) {
            if (removed.has(i)) continue
            const val = Store.Entries[i][key]
            if (val === null || val === undefined) continue
            if (!groups.has(val)) groups.set(val, [])
            groups.get(val).push(i)
        }

        for (const indices of groups.values()) {
            if (indices.length <= 1) continue
            resolvedGroups++

            const ranked = indices
                .map(idx => ({ idx, rec: Store.Entries[idx], ...scoreRow(Store.Entries[idx], idx) }))
                .sort((a, b) =>
                    b.statusScore - a.statusScore ||
                    b.fields - a.fields ||
                    a.idx - b.idx
                )

            const winner = ranked[0]
            if (winner.status === 'match') officialPicked++
            else fallbackPicked++

            for (let k = 1; k < ranked.length; k++) {
                const loser = ranked[k]
                // Only borrow missing fields from non-mismatched duplicates so wrong pairs never pollute the keeper.
                if (loser.status !== 'mismatch') {
                    CopyMissingFields(winner.rec, loser.rec)
                }
                removed.add(loser.idx)
            }
        }
    }

    if (removed.size > 0) {
        Store.Entries = Store.Entries.filter((_, idx) => !removed.has(idx))
        RebuildStoreIndexes(Store)
    }

    console.log(`Duplicate core ID resolution: resolved ${resolvedGroups} AniList/MAL groups, removed ${removed.size} duplicate rows (official match: ${officialPicked}, top-row fallback: ${fallbackPicked}).`)
    return { resolvedGroups, removed: removed.size, officialPicked, fallbackPicked }
}

/**
 * Deduplicates remaining unique 1-to-1 IDs after Type lookups.
 * - Multi-season show IDs (TmdbId, TvdbId, ImdbId, TraktId, ShoboiId) are never deduplicated.
 * - AniDbId allows specials/movies/different known types and known+unknown pairs,
 *   removing only extra duplicate rows when both sides have Unknown (null) Type.
 * - All other 1-to-1 unique IDs keep the top (richest, earliest) row and remove duplicates.
 */
export function DeduplicateUniqueIds(Store) {
    const removed = new Set()
    const removedByField = {}

    // 1. AniDbId (specials & movies often share the main series AniDB ID)
    const anidbGroups = new Map()
    for (let i = 0; i < Store.Entries.length; i++) {
        const id = Store.Entries[i].AniDbId
        if (id === null || id === undefined) continue
        if (!anidbGroups.has(id)) anidbGroups.set(id, [])
        anidbGroups.get(id).push(i)
    }

    let anidbRemoved = 0
    for (const indices of anidbGroups.values()) {
        if (indices.length <= 1) continue
        // Only deduplicate among rows whose Type is Unknown (null);
        // keep different known types, known+unknown pairs, and separate titled specials/movies.
        const unknownRows = indices
            .filter(idx => Store.Entries[idx].Type === null)
            .map(idx => ({
                idx,
                hasCore: (Store.Entries[idx].AniListId !== null ? 2 : 0) + (Store.Entries[idx].MyAnimeListId !== null ? 1 : 0),
                fields: CountFilledFields(Store.Entries[idx])
            }))
            .sort((a, b) => b.hasCore - a.hasCore || b.fields - a.fields || a.idx - b.idx)

        if (unknownRows.length > 1) {
            for (let k = 1; k < unknownRows.length; k++) {
                removed.add(unknownRows[k].idx)
                anidbRemoved++
            }
        }
    }
    if (anidbRemoved > 0) removedByField.AniDbId = anidbRemoved

    // 2. Remaining 1-to-1 unique IDs (keep top row, remove duplicate)
    const oneToOneKeys = UNIQUE_ID_KEYS.filter(
        k => k !== 'AniListId' && k !== 'MyAnimeListId' && k !== 'AniDbId'
    )

    for (const key of oneToOneKeys) {
        const groups = new Map()
        for (let i = 0; i < Store.Entries.length; i++) {
            if (removed.has(i)) continue
            const val = Store.Entries[i][key]
            if (val === null || val === undefined) continue
            if (!groups.has(val)) groups.set(val, [])
            groups.get(val).push(i)
        }

        let fieldRemoved = 0
        for (const indices of groups.values()) {
            if (indices.length <= 1) continue
            const ranked = indices
                .map(idx => ({
                    idx,
                    hasCore: (Store.Entries[idx].AniListId !== null ? 2 : 0) + (Store.Entries[idx].MyAnimeListId !== null ? 1 : 0),
                    fields: CountFilledFields(Store.Entries[idx])
                }))
                .sort((a, b) => b.hasCore - a.hasCore || b.fields - a.fields || a.idx - b.idx)

            for (let k = 1; k < ranked.length; k++) {
                removed.add(ranked[k].idx)
                fieldRemoved++
            }
        }
        if (fieldRemoved > 0) removedByField[key] = fieldRemoved
    }

    if (removed.size > 0) {
        Store.Entries = Store.Entries.filter((_, idx) => !removed.has(idx))
        RebuildStoreIndexes(Store)
    }

    console.log(`Unique ID deduplication: removed ${removed.size} duplicate rows.`, Object.keys(removedByField).length ? removedByField : '(none)')
    return { removed: removed.size, removedByField }
}

/**
 * Fixes entries inside shared AniDbId groups when animap provides a single
 * different AniDbId for that entry's AniListId (keeps genuinely shared groups intact).
 */
export function FixSharedAniDbIdsFromAnimap(Store, animapData) {
    if (!animapData?.entries?.length) return 0
    const counts = new Map()
    for (const rec of Store.Entries) {
        if (rec.AniDbId !== null) counts.set(rec.AniDbId, (counts.get(rec.AniDbId) || 0) + 1)
    }

    const animapByAl = new Map()
    for (const e of animapData.entries) {
        const alId = ToPositiveInt(e?.anilist_id)
        const adbList = Array.isArray(e?.ids?.anidb)
            ? [...new Set(e.ids.anidb.map(ToPositiveInt).filter(id => id !== null))]
            : []
        if (alId !== null && adbList.length === 1) {
            animapByAl.set(alId, adbList[0])
        }
    }

    let fixed = 0
    for (const rec of Store.Entries) {
        if (rec.AniDbId === null || (counts.get(rec.AniDbId) || 0) <= 1) continue
        if (rec.AniListId === null) continue
        const properId = animapByAl.get(rec.AniListId)
        if (properId && properId !== rec.AniDbId) {
            rec.AniDbId = properId
            fixed++
        }
    }

    if (fixed > 0) {
        RebuildStoreIndexes(Store)
        console.log(`Fixed ${fixed} wrong shared AniDbId values using animap.`)
    }
    return fixed
}

async function FetchMalSingle(malId, malToken, maxRetries = 4) {
    const authHeaders = (malToken.includes('.') || malToken.length > 64)
        ? { Authorization: `Bearer ${malToken}` }
        : { 'X-MAL-CLIENT-ID': malToken }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const res = await fetch(`https://api.myanimelist.net/v2/anime/${malId}?fields=media_type`, {
                method: 'GET',
                headers: {
                    ...authHeaders,
                    Accept: 'application/json'
                },
                signal: AbortSignal.timeout(30_000)
            })

            if (res.status === 404) return { status: 404, type: null }

            if (res.status === 429 || res.status >= 500) {
                if (attempt < maxRetries) {
                    const waitMs = ParseRetryWaitMs(res.headers, attempt, 60)
                    console.warn(`(MAL) Rate/server limit ${res.status} for MAL ID ${malId}. Waiting ${Math.ceil(waitMs / 1_000)}s...`)
                    await delay(waitMs)
                    continue
                }
                return { status: res.status, type: null }
            }

            if (!res.ok) {
                return { status: res.status, type: null }
            }

            const json = await res.json()
            return { status: 200, type: NormalizeType(json?.media_type) }
        } catch (error) {
            if (attempt < maxRetries) {
                await delay(Math.min(5 * (2 ** attempt), 60) * 1_000)
                continue
            }
            console.warn(`(MAL) Network error for MAL ID ${malId}: ${error.message}`)
            return { status: 0, type: null }
        }
    }
    return { status: 0, type: null }
}

export async function FetchTenraiFormats(malIds, maxRetries = 5) {
    const uniqueIds = [...new Set((malIds || []).map(ToPositiveInt).filter(id => id !== null))]
    const formatById = new Map()
    if (!uniqueIds.length) return formatById

    // Tenrai /v4/anime supports up to 100 comma-separated MAL IDs per request (no Server Key needed).
    // Real rate limit header: "second";q=4;w=1, "minute";q=120;w=60 -> stay safely at 2 req/s & 120 req/min.
    const batchSize = 100
    const batches = []
    for (let i = 0; i < uniqueIds.length; i += batchSize) {
        batches.push(uniqueIds.slice(i, i + batchSize))
    }

    const { limiter, pause, getPause } = CreateRateLimiter(120, 500, 2)
    console.log(`Looking up ${uniqueIds.length} missing types on Tenrai in ${batches.length} batches (100/batch, max 2 req/s & 120 req/min)...`)

    const fetchBatch = async (ids, batchIndex) => {
        const url = `https://api.tenrai.org/v4/anime?ids=${ids.join(',')}&limit=100&unapproved=true`
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                const res = await limiter.schedule(async () => {
                    const activePause = getPause()
                    if (activePause) await activePause
                    return fetch(url, {
                        method: 'GET',
                        headers: {
                            Accept: 'application/json',
                            'User-Agent': 'AnimeMappingsBot/1.0 (https://github.com/SIMPLYAKIB/AnimeMappings)'
                        },
                        signal: AbortSignal.timeout(30_000)
                    })
                })

                if (res.status === 429 || res.status >= 500) {
                    const waitMs = ParseRetryWaitMs(res.headers, attempt, 60)
                    if (res.status === 429) pause(waitMs)
                    if (attempt < maxRetries) {
                        console.warn(`(Tenrai) Rate/server limit ${res.status} on batch ${batchIndex + 1}/${batches.length}. Waiting ${Math.ceil(waitMs / 1_000)}s...`)
                        continue
                    }
                    console.warn(`(Tenrai) Batch ${batchIndex + 1} failed after ${maxRetries} retries with status ${res.status}.`)
                    return
                }

                if (!res.ok) {
                    console.warn(`(Tenrai) Batch ${batchIndex + 1} returned HTTP ${res.status}.`)
                    return
                }

                const json = await res.json()
                const items = Array.isArray(json?.data) ? json.data : []
                for (const item of items) {
                    const malId = ToPositiveInt(item?.mal_id)
                    const type = NormalizeType(item?.type)
                    if (malId !== null && type !== null && !formatById.has(malId)) {
                        formatById.set(malId, type)
                    }
                }
                return
            } catch (error) {
                if (attempt < maxRetries) {
                    const waitMs = Math.min(2 * (2 ** attempt), 30) * 1_000
                    console.warn(`(Tenrai) Network error on batch ${batchIndex + 1}: ${error.message}. Retrying...`)
                    pause(waitMs)
                    continue
                }
                console.warn(`(Tenrai) Batch ${batchIndex + 1} failed: ${error.message}`)
                return
            }
        }
    }

    await Promise.all(batches.map((ids, idx) => fetchBatch(ids, idx)))
    console.log(`(Tenrai) Resolved ${formatById.size} formats.`)
    return formatById
}

async function FetchMalFormats(malIds, malToken, outNotFoundIds = null, maxRuntimeMs = 12 * 60_000) {
    const formatById = new Map()
    if (!malIds.length) return formatById

    if (!malToken) {
        console.warn('MYANIMELIST_TOKEN is not set; skipping MyAnimeList lookup and falling back to Shikimori GraphQL.')
        return formatById
    }

    // 3 parallel requests per 1 second = 180 req/min max, with a safety cap so jobs never time out
    const chunkSize = 3
    const intervalMs = 1_000
    const maxPerMinute = 180
    const hardStopAt = Date.now() + maxRuntimeMs
    let windowStart = Date.now()
    let windowCount = 0

    console.log(`Looking up ${malIds.length} missing types on MyAnimeList (3 parallel / 1s, max 180 req/min)...`)

    for (let i = 0; i < malIds.length; i += chunkSize) {
        if (Date.now() >= hardStopAt) {
            console.warn(`(MAL) Safety time limit reached (${Math.round(maxRuntimeMs / 60_000)}m) with ${malIds.length - i} IDs remaining; passing the rest to Shikimori GraphQL.`)
            break
        }

        const elapsed = Date.now() - windowStart
        if (windowCount >= maxPerMinute && elapsed < 60_000) {
            const waitMs = (60_000 - elapsed) + 500
            console.log(`(MAL) 1-minute window limit reached. Pausing ${Math.ceil(waitMs / 1_000)}s...`)
            await delay(waitMs)
            windowStart = Date.now()
            windowCount = 0
        } else if (elapsed >= 60_000) {
            windowStart = Date.now()
            windowCount = 0
        }

        const chunk = malIds.slice(i, i + chunkSize)
        const startedAt = Date.now()
        const results = await Promise.all(chunk.map(id => FetchMalSingle(id, malToken)))
        windowCount += chunk.length

        for (let j = 0; j < chunk.length; j++) {
            const res = results[j]
            if (res.status === 401 || res.status === 403) {
                console.error(`(MAL) Authentication error (${res.status}). Verify your MYANIMELIST_TOKEN secret.`)
                process.exit(1)
            }
            if (res.status === 404 && outNotFoundIds) {
                outNotFoundIds.add(chunk[j])
            }
            if (res.type) {
                formatById.set(chunk[j], res.type)
            }
        }

        if (i + chunkSize < malIds.length) {
            const spent = Date.now() - startedAt
            if (spent < intervalMs) {
                await delay(intervalMs - spent)
            }
        }
    }

    console.log(`(MAL) Resolved ${formatById.size} formats.`)
    return formatById
}

/**
 * Clears confirmed 404/not-found AniListId or MyAnimeListId values and removes
 * any entry that no longer has either core ID.
 */
export function RemoveNotFoundCoreIds(Store, missingAlIds = new Set(), notFoundMalIds = new Set()) {
    let clearedAl = 0
    let clearedMal = 0
    let droppedRows = 0
    const next = []

    for (const rec of Store.Entries) {
        if (rec.AniListId !== null && missingAlIds.has(rec.AniListId)) {
            rec.AniListId = null
            clearedAl++
        }
        if (rec.MyAnimeListId !== null && notFoundMalIds.has(rec.MyAnimeListId)) {
            rec.MyAnimeListId = null
            clearedMal++
        }
        if (rec.AniListId === null && rec.MyAnimeListId === null) {
            droppedRows++
            continue
        }
        next.push(rec)
    }

    if (clearedAl > 0 || clearedMal > 0 || droppedRows > 0) {
        Store.Entries = next
        RebuildStoreIndexes(Store)
    }

    if (clearedAl > 0 || clearedMal > 0 || droppedRows > 0) {
        console.log(`Removed confirmed 404/not-found IDs: ${clearedAl} AniListId, ${clearedMal} MyAnimeListId, ${droppedRows} entries dropped.`)
    }
    return { clearedAl, clearedMal, droppedRows }
}

export async function FetchShikimoriFormats(malIds, maxRetries = 5) {
    const uniqueIds = [...new Set((malIds || []).map(ToPositiveInt).filter(id => id !== null))]
    const formatById = new Map()
    if (!uniqueIds.length) return formatById

    const batchSize = 50
    const batches = []
    for (let i = 0; i < uniqueIds.length; i += batchSize) {
        batches.push(uniqueIds.slice(i, i + batchSize))
    }

    // Shikimori limits: max 5 req/sec and 90 req/min -> space evenly at 670ms (~1.5 req/s) across all 60s
    const { limiter, pause, getPause } = CreateRateLimiter(90, 670, 2)
    console.log(`Looking up ${uniqueIds.length} missing types on Shikimori GraphQL in ${batches.length} batches (50/batch, 1 req/670ms & 90 req/min)...`)

    const fetchBatch = async (ids, batchIndex) => {
        const idsStr = ids.join(',')
        const query = `{ animes(ids: "${idsStr}", limit: 50) { id malId kind } }`
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                const res = await limiter.schedule(async () => {
                    const activePause = getPause()
                    if (activePause) await activePause
                    return fetch('https://shikimori.one/api/graphql', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Accept: 'application/json',
                            'User-Agent': 'AnimeMappingsBot/1.0 (https://github.com/SIMPLYAKIB/AnimeMappings)'
                        },
                        body: JSON.stringify({ query }),
                        signal: AbortSignal.timeout(30_000)
                    })
                })

                if (res.status === 429 || res.status >= 500) {
                    const waitMs = ParseRetryWaitMs(res.headers, attempt, 60)
                    if (res.status === 429) pause(waitMs)
                    if (attempt < maxRetries) {
                        console.warn(`(Shikimori) Rate/server limit ${res.status} on batch ${batchIndex + 1}/${batches.length}. Waiting ${Math.ceil(waitMs / 1_000)}s...`)
                        continue
                    }
                    console.warn(`(Shikimori) Batch ${batchIndex + 1} failed after ${maxRetries} retries with status ${res.status}.`)
                    return
                }

                if (!res.ok) {
                    console.warn(`(Shikimori) Batch ${batchIndex + 1} returned HTTP ${res.status}.`)
                    return
                }

                const json = await res.json()
                const animes = json?.data?.animes || []
                for (const a of animes) {
                    const malId = ToPositiveInt(a?.malId ?? a?.id)
                    const type = NormalizeType(a?.kind)
                    if (malId !== null && type !== null && !formatById.has(malId)) {
                        formatById.set(malId, type)
                    }
                }
                return
            } catch (error) {
                if (attempt < maxRetries) {
                    const waitMs = Math.min(2 * (2 ** attempt), 30) * 1_000
                    console.warn(`(Shikimori) Network error on batch ${batchIndex + 1}: ${error.message}. Retrying...`)
                    pause(waitMs)
                    continue
                }
                console.warn(`(Shikimori) Batch ${batchIndex + 1} failed: ${error.message}`)
                return
            }
        }
    }

    await Promise.all(batches.map((ids, idx) => fetchBatch(ids, idx)))
    console.log(`(Shikimori) Resolved ${formatById.size} formats.`)
    return formatById
}

/**
 * Shared live pull-queue running Tenrai (100/batch, 2 req/s & 120/min),
 * Shikimori (50/batch, 1 req/670ms & 90/min), and MyAnimeList (3 req/s & 180/min)
 * simultaneously. Each worker pops the next unresolved IDs only when it is free.
 * Any ID missing from Tenrai/Shikimori is handed to MAL for final lookup & HTTP 404 verification.
 */
export async function FetchMalFormatsPool(malIds, malToken, outNotFoundIds = null, malMaxRuntimeMs = 12 * 60_000) {
    const uniqueIds = [...new Set((malIds || []).map(ToPositiveInt).filter(id => id !== null))]
    const formatById = new Map()
    if (!uniqueIds.length) return formatById

    const hasMal = Boolean(malToken)
    if (!hasMal) {
        console.warn('MYANIMELIST_TOKEN is not set; running Tenrai + Shikimori live queue without MyAnimeList.')
    }

    const pendingQueue = [...uniqueIds]
    const malVerifyQueue = []
    const retries = new Map()
    const missedBy = new Map()
    const MAX_ID_RETRIES = 4
    let activeInFlight = 0

    const takeBatch = (queue, size) => {
        if (!queue.length) return []
        return queue.splice(0, size)
    }

    const takeForBatchApi = (apiName, size) => {
        const picked = []
        const deferred = []
        while (picked.length < size && pendingQueue.length > 0) {
            const id = pendingQueue.shift()
            if (formatById.has(id) || outNotFoundIds?.has(id)) continue
            const missed = missedBy.get(id)
            if (missed?.has(apiName)) {
                deferred.push(id)
                continue
            }
            picked.push(id)
        }
        if (deferred.length > 0) pendingQueue.push(...deferred)
        return picked
    }

    const requeueFailed = ids => {
        for (const id of ids) {
            if (formatById.has(id) || outNotFoundIds?.has(id)) continue
            const nextAttempt = (retries.get(id) || 0) + 1
            if (nextAttempt <= MAX_ID_RETRIES) {
                retries.set(id, nextAttempt)
                pendingQueue.push(id)
            } else if (hasMal && !malVerifyQueue.includes(id)) {
                malVerifyQueue.push(id)
            }
        }
    }

    const markMissedByBatchApi = (apiName, ids) => {
        for (const id of ids) {
            if (formatById.has(id) || outNotFoundIds?.has(id)) continue
            if (!missedBy.has(id)) missedBy.set(id, new Set())
            const missed = missedBy.get(id)
            missed.add(apiName)
            if (hasMal) {
                malVerifyQueue.push(id)
            } else {
                const otherApi = apiName === 'Tenrai' ? 'Shikimori' : 'Tenrai'
                if (!missed.has(otherApi)) pendingQueue.push(id)
            }
        }
    }

    const stats = { Tenrai: 0, Shikimori: 0, MAL: 0 }
    const tenraiLimiter = CreateRateLimiter(120, 500, 2)
    const shikiLimiter = CreateRateLimiter(90, 670, 2)
    const malHardStopAt = Date.now() + malMaxRuntimeMs
    let malStopped = !hasMal

    console.log(`Looking up ${uniqueIds.length} missing types on shared live queue (Tenrai 100/batch + Shikimori 50/batch${hasMal ? ' + MAL 3 req/s' : ''})...`)

    const hasPendingFor = apiName =>
        pendingQueue.some(id => !formatById.has(id) && !outNotFoundIds?.has(id) && !missedBy.get(id)?.has(apiName))

    const runTenraiWorker = async () => {
        while (activeInFlight > 0 || hasPendingFor('Tenrai')) {
            if (!hasPendingFor('Tenrai')) {
                await delay(50)
                continue
            }
            const activePause = tenraiLimiter.getPause()
            if (activePause) {
                await activePause
                continue
            }
            const batch = takeForBatchApi('Tenrai', 100)
            if (!batch.length) {
                await delay(50)
                continue
            }
            activeInFlight++
            try {
                const res = await tenraiLimiter.limiter.schedule(async () => {
                    const p = tenraiLimiter.getPause()
                    if (p) await p
                    return fetch(`https://api.tenrai.org/v4/anime?ids=${batch.join(',')}&limit=100&unapproved=true`, {
                        method: 'GET',
                        headers: {
                            Accept: 'application/json',
                            'User-Agent': 'AnimeMappingsBot/1.0 (https://github.com/SIMPLYAKIB/AnimeMappings)'
                        },
                        signal: AbortSignal.timeout(30_000)
                    })
                })

                if (res.status === 429 || res.status >= 500) {
                    const waitMs = ParseRetryWaitMs(res.headers, 0, 60)
                    if (res.status === 429) tenraiLimiter.pause(waitMs)
                    console.warn(`(Tenrai) Status ${res.status} on batch of ${batch.length}. Pausing ${Math.ceil(waitMs / 1_000)}s and re-queueing...`)
                    requeueFailed(batch)
                    continue
                }
                if (!res.ok) {
                    console.warn(`(Tenrai) HTTP ${res.status} on batch of ${batch.length}; re-queueing.`)
                    requeueFailed(batch)
                    continue
                }

                const json = await res.json()
                const items = Array.isArray(json?.data) ? json.data : []
                const found = new Set()
                for (const item of items) {
                    const malId = ToPositiveInt(item?.mal_id)
                    const type = NormalizeType(item?.type)
                    if (malId !== null && type !== null) {
                        found.add(malId)
                        if (!formatById.has(malId)) {
                            formatById.set(malId, type)
                            stats.Tenrai++
                        }
                    }
                }
                markMissedByBatchApi('Tenrai', batch.filter(id => !found.has(id)))
            } catch (error) {
                console.warn(`(Tenrai) Network error: ${error.message}. Re-queueing batch...`)
                tenraiLimiter.pause(5_000)
                requeueFailed(batch)
            } finally {
                activeInFlight--
            }
        }
    }

    const runShikimoriWorker = async () => {
        while (activeInFlight > 0 || hasPendingFor('Shikimori')) {
            if (!hasPendingFor('Shikimori')) {
                await delay(50)
                continue
            }
            const activePause = shikiLimiter.getPause()
            if (activePause) {
                await activePause
                continue
            }
            const batch = takeForBatchApi('Shikimori', 50)
            if (!batch.length) {
                await delay(50)
                continue
            }
            activeInFlight++
            try {
                const query = `{ animes(ids: "${batch.join(',')}", limit: 50) { id malId kind } }`
                const res = await shikiLimiter.limiter.schedule(async () => {
                    const p = shikiLimiter.getPause()
                    if (p) await p
                    return fetch('https://shikimori.one/api/graphql', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Accept: 'application/json',
                            'User-Agent': 'AnimeMappingsBot/1.0 (https://github.com/SIMPLYAKIB/AnimeMappings)'
                        },
                        body: JSON.stringify({ query }),
                        signal: AbortSignal.timeout(30_000)
                    })
                })

                if (res.status === 429 || res.status >= 500) {
                    const waitMs = ParseRetryWaitMs(res.headers, 0, 60)
                    if (res.status === 429) shikiLimiter.pause(waitMs)
                    console.warn(`(Shikimori) Status ${res.status} on batch of ${batch.length}. Pausing ${Math.ceil(waitMs / 1_000)}s and re-queueing...`)
                    requeueFailed(batch)
                    continue
                }
                if (!res.ok) {
                    console.warn(`(Shikimori) HTTP ${res.status} on batch of ${batch.length}; re-queueing.`)
                    requeueFailed(batch)
                    continue
                }

                const json = await res.json()
                const animes = Array.isArray(json?.data?.animes) ? json.data.animes : []
                const found = new Set()
                for (const a of animes) {
                    const malId = ToPositiveInt(a?.malId ?? a?.id)
                    const type = NormalizeType(a?.kind)
                    if (malId !== null && type !== null) {
                        found.add(malId)
                        if (!formatById.has(malId)) {
                            formatById.set(malId, type)
                            stats.Shikimori++
                        }
                    }
                }
                markMissedByBatchApi('Shikimori', batch.filter(id => !found.has(id)))
            } catch (error) {
                console.warn(`(Shikimori) Network error: ${error.message}. Re-queueing batch...`)
                shikiLimiter.pause(5_000)
                requeueFailed(batch)
            } finally {
                activeInFlight--
            }
        }
    }

    const runMalWorker = async () => {
        if (!hasMal) return
        let windowStart = Date.now()
        let windowCount = 0

        while (activeInFlight > 0 || malVerifyQueue.length > 0 || pendingQueue.length > 0) {
            if (Date.now() >= malHardStopAt) {
                malStopped = true
                console.warn(`(MAL) Safety time limit reached (${Math.round(malMaxRuntimeMs / 60_000)}m); leaving remaining IDs to Tenrai + Shikimori.`)
                break
            }

            // Prefer IDs already missed by Tenrai/Shikimori (for final type + HTTP 404 check), otherwise pull live from pending.
            let chunk = takeBatch(malVerifyQueue, 3)
            if (chunk.length < 3) {
                chunk.push(...takeBatch(pendingQueue, 3 - chunk.length))
            }
            chunk = chunk.filter(id => !formatById.has(id) && !outNotFoundIds?.has(id))
            if (!chunk.length) {
                await delay(50)
                continue
            }

            const elapsed = Date.now() - windowStart
            if (windowCount >= 180 && elapsed < 60_000) {
                await delay((60_000 - elapsed) + 500)
                windowStart = Date.now()
                windowCount = 0
            } else if (elapsed >= 60_000) {
                windowStart = Date.now()
                windowCount = 0
            }

            activeInFlight++
            const startedAt = Date.now()
            try {
                const results = await Promise.all(chunk.map(id => FetchMalSingle(id, malToken, 2)))
                windowCount += chunk.length
                for (let j = 0; j < chunk.length; j++) {
                    const id = chunk[j]
                    const res = results[j]
                    if (res.status === 401 || res.status === 403) {
                        console.error(`(MAL) Authentication error (${res.status}). Verify your MYANIMELIST_TOKEN secret.`)
                        process.exit(1)
                    }
                    if (res.status === 404 && outNotFoundIds) {
                        outNotFoundIds.add(id)
                    } else if (res.type && !formatById.has(id)) {
                        formatById.set(id, res.type)
                        stats.MAL++
                    } else if (res.status === 0 || res.status === 429 || res.status >= 500) {
                        requeueFailed([id])
                    }
                }
            } finally {
                activeInFlight--
            }

            const spent = Date.now() - startedAt
            if (spent < 1_000 && (malVerifyQueue.length > 0 || pendingQueue.length > 0)) {
                await delay(1_000 - spent)
            }
        }
    }

    await Promise.all([
        runTenraiWorker(),
        runTenraiWorker(),
        runShikimoriWorker(),
        runShikimoriWorker(),
        runMalWorker()
    ])

    console.log(`(MAL pool live queue) Resolved ${formatById.size} formats (Tenrai=${stats.Tenrai}, Shikimori=${stats.Shikimori}, MAL=${stats.MAL}${malStopped && hasMal ? ', MAL capped' : ''}).`)
    return formatById
}

// --- Final formatting, tracking stats, and permanent ID reconciliation ---

/**
 * Normalizes field order, strips internal _meta, omits seasons for movies,
 * sorts entries deterministically, and assigns temporary sequential IDs.
 */
export function FinalizeEntries(rawEntries) {
    const cleaned = rawEntries.map(Entry => {
        const type = Entry.Type ?? null
        const isMovie = type === 'Movie'

        const tmdbId = isMovie
            ? (Entry._meta.tmdbMovieId ?? Entry.TmdbId ?? Entry._meta.tmdbShowId ?? null)
            : (Entry._meta.tmdbShowId ?? Entry.TmdbId ?? Entry._meta.tmdbMovieId ?? null)

        const tvdbId = isMovie
            ? (Entry._meta.tvdbMovieId ?? Entry.TvdbId ?? Entry._meta.tvdbShowId ?? null)
            : (Entry._meta.tvdbShowId ?? Entry.TvdbId ?? Entry._meta.tvdbMovieId ?? null)

        const out = {
            Id: 0,
            AniListId: Entry.AniListId,
            MyAnimeListId: Entry.MyAnimeListId,
            ShikimoriId: Entry.MyAnimeListId ?? null,
            AniDbId: Entry.AniDbId,
            KitsuId: Entry.KitsuId,
            TmdbId: tmdbId,
            TvdbId: tvdbId,
            ImdbId: Entry.ImdbId,
            SimklId: Entry.SimklId,
            AnimePlanetId: Entry.AnimePlanetId,
            AniSearchId: Entry.AniSearchId,
            LiveChartId: Entry.LiveChartId,
            AnimeNewsNetworkId: Entry.AnimeNewsNetworkId,
            AnimeCountdownId: Entry.AnimeCountdownId,
            AnnictId: Entry.AnnictId,
            TraktId: Entry.TraktId,
            ShoboiId: Entry.ShoboiId,
            NotifyId: Entry.NotifyId,
            HikkaId: Entry.HikkaId,
            KaizeId: Entry.KaizeId,
            NautiljonId: Entry.NautiljonId,
            SilverYashaId: Entry.SilverYashaId,
            OtakotakuId: Entry.OtakotakuId,
            LetterboxdId: Entry.LetterboxdId,
            BangumiId: Entry.BangumiId,
            Type: type
        }

        if (!isMovie) {
            out.TvdbSeason = Array.isArray(Entry.TvdbSeason) && Entry.TvdbSeason.length > 0
                ? MergeAdjacentSeasonSegments(Entry.TvdbSeason)
                : null
            out.TmdbSeason = Array.isArray(Entry.TmdbSeason) && Entry.TmdbSeason.length > 0
                ? MergeAdjacentSeasonSegments(Entry.TmdbSeason)
                : null
        }

        return out
    })

    const numCmp = (a, b) => {
        const av = a ?? Infinity
        const bv = b ?? Infinity
        return av - bv
    }

    cleaned.sort((a, b) =>
        numCmp(a.AniListId, b.AniListId) ||
        numCmp(a.MyAnimeListId, b.MyAnimeListId) ||
        numCmp(a.AniDbId, b.AniDbId) ||
        numCmp(a.KitsuId, b.KitsuId) ||
        numCmp(a.TmdbId, b.TmdbId) ||
        numCmp(a.TvdbId, b.TvdbId) ||
        numCmp(a.SimklId, b.SimklId) ||
        numCmp(a.AniSearchId, b.AniSearchId) ||
        numCmp(a.LiveChartId, b.LiveChartId) ||
        numCmp(a.AnimeNewsNetworkId, b.AnimeNewsNetworkId) ||
        numCmp(a.AnimeCountdownId, b.AnimeCountdownId) ||
        numCmp(a.AnnictId, b.AnnictId) ||
        numCmp(a.TraktId, b.TraktId) ||
        numCmp(a.ShoboiId, b.ShoboiId) ||
        numCmp(a.KaizeId, b.KaizeId) ||
        numCmp(a.NautiljonId, b.NautiljonId) ||
        numCmp(a.SilverYashaId, b.SilverYashaId) ||
        numCmp(a.OtakotakuId, b.OtakotakuId) ||
        numCmp(a.LetterboxdId, b.LetterboxdId) ||
        numCmp(a.BangumiId, b.BangumiId) ||
        (a.AnimePlanetId ?? '').localeCompare(b.AnimePlanetId ?? '') ||
        (a.NotifyId ?? '').localeCompare(b.NotifyId ?? '') ||
        (a.HikkaId ?? '').localeCompare(b.HikkaId ?? '') ||
        (a.ImdbId ?? '').localeCompare(b.ImdbId ?? '')
    )

    for (let i = 0; i < cleaned.length; i++) {
        cleaned[i].Id = i + 1
    }

    return cleaned
}

const TRACK_ID_FIELDS = [
    'AniListId',
    'MyAnimeListId',
    'ShikimoriId',
    'AniDbId',
    'KitsuId',
    'TmdbId',
    'TvdbId',
    'ImdbId',
    'SimklId',
    'AnimePlanetId',
    'AniSearchId',
    'LiveChartId',
    'AnimeNewsNetworkId',
    'AnimeCountdownId',
    'AnnictId',
    'TraktId',
    'ShoboiId',
    'NotifyId',
    'HikkaId',
    'KaizeId',
    'NautiljonId',
    'SilverYashaId',
    'OtakotakuId',
    'LetterboxdId',
    'BangumiId'
]

export function CompressIdRanges(ids) {
    if (!ids || ids.length === 0) return null
    const sorted = [...new Set(ids)].sort((a, b) => a - b)
    const parts = []
    let start = sorted[0]
    let end = sorted[0]

    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] === end + 1) {
            end = sorted[i]
        } else {
            parts.push(start === end ? String(start) : `${start}-${end}`)
            start = sorted[i]
            end = sorted[i]
        }
    }
    parts.push(start === end ? String(start) : `${start}-${end}`)
    return parts.join(', ')
}

/**
 * Builds the Entry, MissingEntry, and MissingsId report saved to data/tracks.json.
 */
export function BuildTracksStats(entries) {
    const entryCounts = {
        Total: entries.length
    }
    const missingCounts = {}
    const missingIdLists = {}

    for (const field of TRACK_ID_FIELDS) {
        entryCounts[field] = 0
        missingCounts[field] = 0
        missingIdLists[field] = []
    }

    entryCounts.TvdbSeason = 0
    entryCounts.TmdbSeason = 0
    entryCounts.Type = {
        'Tv Show': 0,
        'Special': 0,
        'OVA': 0,
        'ONA': 0,
        'Music': 0,
        'Movie': 0,
        'PV': 0,
        'CM': 0,
        'Unknown': 0
    }

    missingCounts.Type = 0
    missingCounts.TvdbSeason = 0
    missingCounts.TmdbSeason = 0

    missingIdLists.Type = []
    missingIdLists.TvdbSeason = []
    missingIdLists.TmdbSeason = []

    for (const Entry of entries) {
        for (const field of TRACK_ID_FIELDS) {
            if (Entry[field] !== null && Entry[field] !== undefined) {
                entryCounts[field]++
            } else {
                missingCounts[field]++
                missingIdLists[field].push(Entry.Id)
            }
        }

        const typeKey = Entry.Type && Object.prototype.hasOwnProperty.call(entryCounts.Type, Entry.Type)
            ? Entry.Type
            : 'Unknown'
        entryCounts.Type[typeKey]++

        if (typeKey === 'Unknown') {
            missingCounts.Type++
            missingIdLists.Type.push(Entry.Id)
        }

        if (Entry.Type !== 'Movie') {
            if (Entry.TvdbSeason !== null && Entry.TvdbSeason !== undefined) {
                entryCounts.TvdbSeason++
            } else {
                missingCounts.TvdbSeason++
                missingIdLists.TvdbSeason.push(Entry.Id)
            }

            if (Entry.TmdbSeason !== null && Entry.TmdbSeason !== undefined) {
                entryCounts.TmdbSeason++
            } else {
                missingCounts.TmdbSeason++
                missingIdLists.TmdbSeason.push(Entry.Id)
            }
        }
    }

    const missingsId = {}
    for (const [key, ids] of Object.entries(missingIdLists)) {
        missingsId[key] = CompressIdRanges(ids)
    }

    return {
        Entry: entryCounts,
        MissingEntry: missingCounts,
        MissingsId: missingsId
    }
}

function SortSeasonMap(seasonVal) {
    if (seasonVal === null || seasonVal === undefined) return null
    if (Array.isArray(seasonVal)) {
        return seasonVal.map(seg => ({
            Season: seg.Season ?? null,
            Start: seg.Start ?? null,
            End: seg.End ?? null
        }))
    }
    if (typeof seasonVal !== 'object') return seasonVal
    const sorted = {}
    for (const key of Object.keys(seasonVal).sort((a, b) => Number(a) - Number(b))) {
        const range = seasonVal[key]
        sorted[key] = range && typeof range === 'object'
            ? { Start: range.Start ?? null, End: range.End ?? null }
            : range
    }
    return sorted
}

function CanonicalizeEntryForCompare(Entry) {
    const base = {
        AniListId: Entry.AniListId ?? null,
        MyAnimeListId: Entry.MyAnimeListId ?? null,
        ShikimoriId: Entry.ShikimoriId ?? null,
        AniDbId: Entry.AniDbId ?? null,
        KitsuId: Entry.KitsuId ?? null,
        TmdbId: Entry.TmdbId ?? null,
        TvdbId: Entry.TvdbId ?? null,
        ImdbId: Entry.ImdbId ?? null,
        SimklId: Entry.SimklId ?? null,
        AnimePlanetId: Entry.AnimePlanetId ?? null,
        AniSearchId: Entry.AniSearchId ?? null,
        LiveChartId: Entry.LiveChartId ?? null,
        AnimeNewsNetworkId: Entry.AnimeNewsNetworkId ?? null,
        AnimeCountdownId: Entry.AnimeCountdownId ?? null,
        AnnictId: Entry.AnnictId ?? null,
        TraktId: Entry.TraktId ?? null,
        ShoboiId: Entry.ShoboiId ?? null,
        NotifyId: Entry.NotifyId ?? null,
        HikkaId: Entry.HikkaId ?? null,
        KaizeId: Entry.KaizeId ?? null,
        NautiljonId: Entry.NautiljonId ?? null,
        SilverYashaId: Entry.SilverYashaId ?? null,
        OtakotakuId: Entry.OtakotakuId ?? null,
        LetterboxdId: Entry.LetterboxdId ?? null,
        BangumiId: Entry.BangumiId ?? null,
        Type: Entry.Type ?? null
    }

    if ('TvdbSeason' in Entry) {
        base.TvdbSeason = SortSeasonMap(Entry.TvdbSeason)
    }
    if ('TmdbSeason' in Entry) {
        base.TmdbSeason = SortSeasonMap(Entry.TmdbSeason)
    }

    return base
}

const MATCH_WEIGHTS = [
    ['AniListId', 1000],
    ['MyAnimeListId', 1000],
    ['AniDbId', 100],
    ['KitsuId', 100],
    ['SimklId', 100],
    ['AniSearchId', 100],
    ['LiveChartId', 100],
    ['AnimePlanetId', 100],
    ['AnimeNewsNetworkId', 100],
    ['AnimeCountdownId', 100],
    ['AnnictId', 100],
    ['NotifyId', 100],
    ['HikkaId', 100],
    ['KaizeId', 100],
    ['NautiljonId', 100],
    ['SilverYashaId', 100],
    ['OtakotakuId', 100],
    ['LetterboxdId', 100],
    ['BangumiId', 100],
    ['TmdbId', 20],
    ['TvdbId', 20],
    ['ImdbId', 20],
    ['TraktId', 20],
    ['ShoboiId', 20]
]

/**
 * Preserves permanent entry IDs by matching unchanged entries first,
 * then matching changed entries by weighted ID overlap.
 */
export function ReconcileWithExisting(freshEntries, previousEntries) {
    if (!previousEntries || previousEntries.length === 0) {
        return {
            entries: freshEntries,
            changed: freshEntries.length > 0,
            added: freshEntries.length,
            updated: 0,
            removed: 0
        }
    }

    let maxId = 0
    const oldExactBuckets = new Map()

    for (let i = 0; i < previousEntries.length; i++) {
        const oldEntry = previousEntries[i]
        const numericId = Number(oldEntry.Id)
        if (Number.isInteger(numericId) && numericId > maxId) maxId = numericId

        const sig = JSON.stringify(CanonicalizeEntryForCompare(oldEntry))
        if (!oldExactBuckets.has(sig)) oldExactBuckets.set(sig, [])
        oldExactBuckets.get(sig).push(i)
    }

    const matchedOldIndices = new Set()
    const matchedFreshToOld = new Map()

    // Stage 1: Exact whole-entry match first (ignoring Id).
    // Guarantees zero false diffs for unchanged entries, even when multiple entries share an ID.
    for (let fIdx = 0; fIdx < freshEntries.length; fIdx++) {
        const freshSig = JSON.stringify(CanonicalizeEntryForCompare(freshEntries[fIdx]))
        const bucket = oldExactBuckets.get(freshSig)
        if (!bucket) continue

        while (bucket.length > 0) {
            const candidateOldIdx = bucket.shift()
            if (!matchedOldIndices.has(candidateOldIdx)) {
                matchedOldIndices.add(candidateOldIdx)
                matchedFreshToOld.set(fIdx, { oldIdx: candidateOldIdx, isSame: true })
                break
            }
        }
    }

    // Stage 2: Match remaining changed entries by multi-value ID indexes (preserving permanent Id).
    const unmatchedFreshIndices = []
    for (let fIdx = 0; fIdx < freshEntries.length; fIdx++) {
        if (!matchedFreshToOld.has(fIdx)) unmatchedFreshIndices.push(fIdx)
    }

    if (unmatchedFreshIndices.length > 0 && matchedOldIndices.size < previousEntries.length) {
        const oldMultiIndexes = new Map(MATCH_WEIGHTS.map(([key]) => [key, new Map()]))

        for (let i = 0; i < previousEntries.length; i++) {
            if (matchedOldIndices.has(i)) continue
            const oldEntry = previousEntries[i]
            for (const [key] of MATCH_WEIGHTS) {
                const val = oldEntry[key]
                if (val === null || val === undefined) continue
                const map = oldMultiIndexes.get(key)
                if (!map.has(val)) map.set(val, [])
                map.get(val).push(i)
            }
        }

        const hasIdConflict = (oldEntry, newEntry) => {
            if (newEntry.AniListId !== null && oldEntry.AniListId != null && newEntry.AniListId !== oldEntry.AniListId) {
                return true
            }
            if (newEntry.MyAnimeListId !== null && oldEntry.MyAnimeListId != null && newEntry.MyAnimeListId !== oldEntry.MyAnimeListId) {
                return true
            }
            return false
        }

        const candidatePairs = []
        for (const fIdx of unmatchedFreshIndices) {
            const fresh = freshEntries[fIdx]
            const seenOldForFresh = new Set()

            for (const [key] of MATCH_WEIGHTS) {
                const val = fresh[key]
                if (val === null || val === undefined) continue
                const oldList = oldMultiIndexes.get(key).get(val)
                if (!oldList) continue

                for (const oldIdx of oldList) {
                    if (seenOldForFresh.has(oldIdx)) continue
                    seenOldForFresh.add(oldIdx)

                    const oldEntry = previousEntries[oldIdx]
                    if (hasIdConflict(oldEntry, fresh)) continue

                    let score = 0
                    for (const [wKey, weight] of MATCH_WEIGHTS) {
                        if (fresh[wKey] !== null && fresh[wKey] !== undefined && fresh[wKey] === oldEntry[wKey]) {
                            score += weight
                        }
                    }
                    if (fresh.Type !== null && fresh.Type === oldEntry.Type) {
                        score += 5
                    }

                    if (score > 0) {
                        candidatePairs.push({ fIdx, oldIdx, score, oldId: Number(oldEntry.Id) || 0 })
                    }
                }
            }
        }

        candidatePairs.sort((a, b) =>
            b.score - a.score ||
            a.oldId - b.oldId ||
            a.fIdx - b.fIdx
        )

        for (const pair of candidatePairs) {
            if (matchedFreshToOld.has(pair.fIdx) || matchedOldIndices.has(pair.oldIdx)) continue
            matchedFreshToOld.set(pair.fIdx, { oldIdx: pair.oldIdx, isSame: false })
            matchedOldIndices.add(pair.oldIdx)
        }
    }

    const reconciled = []
    let added = 0
    let updated = 0

    for (let fIdx = 0; fIdx < freshEntries.length; fIdx++) {
        const fresh = freshEntries[fIdx]
        const match = matchedFreshToOld.get(fIdx)

        if (match) {
            const oldEntry = previousEntries[match.oldIdx]
            if (match.isSame) {
                reconciled.push(oldEntry)
            } else {
                // Replace the entire entry with fresh data while keeping only its permanent Id
                reconciled.push({ ...fresh, Id: oldEntry.Id })
                updated++
            }
        } else {
            reconciled.push({ ...fresh, Id: ++maxId })
            added++
        }
    }

    const removed = previousEntries.length - matchedOldIndices.size
    reconciled.sort((a, b) => a.Id - b.Id)

    return {
        entries: reconciled,
        changed: added > 0 || updated > 0 || removed > 0,
        added,
        updated,
        removed
    }
}

async function FetchSourceJson(name, url) {
    console.log(`Downloading ${name} from ${url}...`)
    const res = await fetch(url)
    if (!res.ok) {
        throw new Error(`Failed downloading ${name}: HTTP ${res.status}`)
    }
    return await res.json()
}

// --- Main workflow runner ---

export async function RunMappingsWorker() {
    fs.mkdirSync(DATA_DIR, { recursive: true })

    const [{ previousEntries, cachedTypeIndexes }, previousTracks] = await Promise.all([
        LoadExistingMappings(MAPPINGS_PATH),
        LoadExistingTracks(TRACKS_PATH)
    ])
    console.log(`Loaded ${previousEntries.length} existing entries for cache & comparison.`)

    const [anibridgeData, fribbData, animeApiData, armData, kometaData, bangumiData, animapData, xmlText, ongoingSubData] = await Promise.all([
        FetchSourceJson('AniBridge (episodes only)', SOURCES.Anibridge).catch(err => {
            console.warn(`AniBridge unavailable (${err.message}); falling back to animap/XML/Fribb season order.`)
            return null
        }),
        FetchSourceJson('Fribb anime-lists', SOURCES.Fribb),
        FetchSourceJson('AnimeAPI', SOURCES.AnimeApi),
        FetchSourceJson('ARM', SOURCES.Arm),
        FetchSourceJson('Kometa Anime-IDs', SOURCES.Kometa).catch(err => {
            console.warn(`Kometa Anime-IDs unavailable (${err.message}); skipping Kometa backfill.`)
            return null
        }),
        FetchSourceJson('bangumi-data', SOURCES.BangumiData).catch(err => {
            console.warn(`bangumi-data unavailable (${err.message}); skipping Bangumi backfill.`)
            return null
        }),
        FetchSourceJson('animap', SOURCES.Animap).catch(err => {
            console.warn(`animap unavailable (${err.message}); falling back to XML/Fribb/AniBridge season order.`)
            return null
        }),
        fetch(SOURCES.AnimeListsXml)
            .then(res => (res.ok ? res.text() : null))
            .catch(err => {
                console.warn(`Anime-Lists XML unavailable (${err.message}); falling back to Fribb/AniBridge season order.`)
                return null
            }),
        FetchSourceJson('AnimeSchedules ongoing sub', SOURCES.OngoingSub).catch(err => {
            console.warn(`AnimeSchedules sub.json unavailable (${err.message}); skipping ongoing sub check.`)
            return null
        })
    ])

    const Store = new MappingStore()

    console.log('Step 1: Processing Fribb anime-lists (base)...')
    ProcessFribbMappings(Store, fribbData)
    console.log(`Entries after Fribb: ${Store.Entries.length}`)

    console.log('Step 2: Merging AnimeAPI...')
    ProcessAnimeApiMappings(Store, animeApiData)
    console.log(`Entries after AnimeAPI: ${Store.Entries.length}`)

    console.log('Step 3: Merging ARM (AniList & MAL IDs only)...')
    ProcessArmMappings(Store, armData)
    console.log(`Entries after ARM: ${Store.Entries.length}`)

    console.log('Step 4: Merging Kometa Anime-IDs (filling missing existing IDs only)...')
    ProcessKometaMappings(Store, kometaData)

    console.log('Step 5: Merging bangumi-data (BangumiId & missing existing IDs only)...')
    ProcessBangumiDataMappings(Store, bangumiData)

    const mergedExtras = Store.Consolidate()
    console.log(`Consolidated ${mergedExtras} conflict-free duplicate rows across AniListId & MyAnimeListId. Total entries: ${Store.Entries.length}`)
    Store.EnrichBySecondaryIds()

    const cacheHits = ApplyCachedTypes(Store.Entries, cachedTypeIndexes)
    console.log(`Applied cached formats from mappings.json: ${cacheHits} entries skipped API lookup.`)

    // Unified batch lookup across AniList (30/min, 1/s) + Taizen (120/min, 2/s) = 150 req/min.
    // Always requests { id idMal format } in packed 50-anime batches covering missing Type,
    // missing AniListId / MyAnimeListId, and duplicate AniListId / MyAnimeListId checks together.
    const dupCoreIds = CollectDuplicateCoreIds(Store.Entries)
    const alIdsToFetch = new Set(dupCoreIds.anilistIds)
    const malIdsToFetch = new Set(dupCoreIds.malIds)

    for (const e of Store.Entries) {
        if (e.AniListId !== null && (e.Type === null || e.MyAnimeListId === null)) {
            alIdsToFetch.add(e.AniListId)
        }
        if (e.MyAnimeListId !== null && (e.AniListId === null || (e.Type === null && e.AniListId === null))) {
            malIdsToFetch.add(e.MyAnimeListId)
        }
    }

    const allAniListIdsToFetch = [...alIdsToFetch]
    const allMalIdsToFetch = [...malIdsToFetch]
    const missingAlIds = new Set()
    const notFoundMalIds = new Set()

    const sharedPool = CreateAniListRateLimiter()
    const { anilistById, anilistByMal } = await FetchAniListAndTaizenPool(
        allAniListIdsToFetch,
        allMalIdsToFetch,
        sharedPool,
        missingAlIds
    )

    if (allAniListIdsToFetch.length === 0 && allMalIdsToFetch.length === 0) {
        console.log('No AniList + Taizen ID or format lookups needed.')
    }

    for (const Entry of Store.Entries) {
        if (Entry.Type === null && Entry.AniListId !== null) {
            const found = anilistById.get(Entry.AniListId)?.format
            if (found) Entry.Type = found
        }
        if (Entry.Type === null && Entry.MyAnimeListId !== null) {
            const found = anilistByMal.get(Entry.MyAnimeListId)?.format
            if (found) Entry.Type = found
        }
    }

    ResolveAniListMalDuplicates(Store, anilistById, anilistByMal)
    BackfillCoreIdsFromMedia(Store, anilistById, anilistByMal)
    if (missingAlIds.size > 0) {
        RemoveNotFoundCoreIds(Store, missingAlIds, notFoundMalIds)
    }

    // Report silent AniListId <-> MyAnimeListId mismatches caught during the same AniList+Taizen pass (#19B)
    let silentMismatches = 0
    for (const rec of Store.Entries) {
        if (rec.AniListId === null || rec.MyAnimeListId === null) continue
        const officialMal = anilistById.get(rec.AniListId)?.idMal ?? null
        if (officialMal !== null && officialMal !== rec.MyAnimeListId) {
            silentMismatches++
        }
    }
    if (silentMismatches > 0) {
        console.warn(`Detected ${silentMismatches} silent AniListId <-> MyAnimeListId mismatches against AniList+Taizen.`)
    }

    const malPoolNeeded = [...new Set(
        Store.Entries
            .filter(e => e.Type === null && e.MyAnimeListId !== null)
            .map(e => e.MyAnimeListId)
    )]

    if (malPoolNeeded.length > 0) {
        const malToken = process.env.MYANIMELIST_TOKEN?.trim()
        const malPoolFormats = await FetchMalFormatsPool(malPoolNeeded, malToken, notFoundMalIds)
        for (const Entry of Store.Entries) {
            if (Entry.Type === null && Entry.MyAnimeListId !== null) {
                const found = malPoolFormats.get(Entry.MyAnimeListId)
                if (found) Entry.Type = found
            }
        }
        if (notFoundMalIds.size > 0) {
            RemoveNotFoundCoreIds(Store, new Set(), notFoundMalIds)
        }
    } else {
        console.log('No Tenrai + Shikimori + MyAnimeList format lookups needed.')
    }

    // Last-resort Type fallback from Fribb only when cache + AniList+Taizen + MAL + Shikimori had nothing (#17A)
    let fribbTypeFallbackCount = 0
    for (const Entry of Store.Entries) {
        if (Entry.Type === null && Entry._meta?.fribbType) {
            Entry.Type = Entry._meta.fribbType
            fribbTypeFallbackCount++
        }
    }
    if (fribbTypeFallbackCount > 0) {
        console.log(`Applied Fribb fallback Type for ${fribbTypeFallbackCount} unresolved entries.`)
    }

    // Deduplicate remaining unique 1-to-1 IDs after Type lookups finish.
    // AniDbId keeps different known types and known+unknown pairs; show-level IDs are untouched.
    DeduplicateUniqueIds(Store)
    FixSharedAniDbIdsFromAnimap(Store, animapData)

    console.log('Step 6: Applying ordered TvdbSeason / TmdbSeason segments (animap -> XML -> Fribb -> AniBridge)...')
    ApplyOrderedSeasonSegments(Store.Entries, animapData, xmlText, anibridgeData)

    const freshEntries = FinalizeEntries(Store.Entries)
    const ongoingAnilistIds = CollectOngoingAniListIds(ongoingSubData)
    ApplyOngoingOpenEnds(freshEntries, ongoingAnilistIds)
    const { entries: finalEntries, changed, added, updated, removed } = ReconcileWithExisting(freshEntries, previousEntries)

    const tracks = BuildTracksStats(finalEntries)
    const tracksChanged = !fs.existsSync(TRACKS_PATH) ||
        JSON.stringify(tracks) !== JSON.stringify(previousTracks)

    if (changed) {
        const output = [...finalEntries, { LastUpdated: NowUnixSeconds() }]
        fs.writeFileSync(MAPPINGS_PATH, JSON.stringify(output, null, 2))
        console.log(`Saved ${finalEntries.length} mappings to ${MAPPINGS_PATH} (+${added} added, ${updated} replaced, ${removed} removed).`)
    } else {
        console.log('No changes detected in mappings. Skipping write to data/mappings.json.')
    }

    if (tracksChanged) {
        fs.writeFileSync(TRACKS_PATH, JSON.stringify(tracks, null, 2))
        console.log(`Saved tracking report to ${TRACKS_PATH} (Total: ${tracks.Entry.Total}, AniList: ${tracks.Entry.AniListId}).`)
    } else {
        console.log('No changes detected in tracks. Skipping write to data/tracks.json.')
    }

    return {
        Changed: changed,
        TracksChanged: tracksChanged,
        Count: finalEntries.length,
        Added: added,
        Updated: updated,
        Removed: removed,
        Tracks: tracks
    }
}
