import Bottleneck from 'bottleneck'
import Fs from 'fs'
import Path from 'path'

const Delay = Ms => new Promise(Resolve => setTimeout(Resolve, Ms))

export const DATA_DIR = './data'
export const MAPPINGS_PATH = Path.join(DATA_DIR, 'mappings.json')
export const TRACKS_PATH = Path.join(DATA_DIR, 'tracks.json')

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

const SECONDARY_UNIQUE_KEYS = UNIQUE_ID_KEYS.filter(Key => !CORE_MATCH_KEYS.includes(Key))

// --- Basic value helpers ---

function NowUnixSeconds() {
    return Math.floor(Date.now() / 1_000)
}

export function ToPositiveInt(Value) {
    if (Value === null || Value === undefined || Value === '') return null
    const Num = Number(Value)
    return Number.isInteger(Num) && Num > 0 ? Num : null
}

export function ToNonEmptyString(Value) {
    if (typeof Value !== 'string') return null
    const Trimmed = Value.trim()
    return Trimmed.length > 0 ? Trimmed : null
}

export function NormalizeType(Raw) {
    if (!Raw || typeof Raw !== 'string') return null
    const Val = Raw.trim().toUpperCase().replace(/[\s-]+/g, '_')
    switch (Val) {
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

function ParseAnibridgeRangeParts(Raw) {
    if (Raw === null || Raw === undefined) return []
    const Str = String(Raw).trim()
    if (!Str) return []

    const Parts = []
    for (const Token of Str.split(',')) {
        const RangePart = Token.split('|')[0].trim()
        if (!RangePart) continue

        if (RangePart.includes('-')) {
            const [StartStr, EndStr] = RangePart.split('-')
            if (!StartStr || StartStr.trim() === '') continue
            const Start = Number(StartStr)
            if (!Number.isInteger(Start) || Start < 1) continue
            if (EndStr === '' || EndStr === undefined) {
                Parts.push({ Start, End: null })
            } else {
                if (EndStr.trim() === '') continue
                const End = Number(EndStr)
                if (Number.isInteger(End) && End >= Start) {
                    Parts.push({ Start, End })
                }
            }
        } else {
            const Single = Number(RangePart)
            if (Number.isInteger(Single) && Single >= 1) {
                Parts.push({ Start: Single, End: Single })
            }
        }
    }
    return Parts
}

/**
 * Compresses episode mappings ordered by source episode number into sequential
 * `{ Season, Start, End }` segments without collapsing non-contiguous seasons.
 */
export function CompressOrderedEpisodePairs(Pairs) {
    if (!Array.isArray(Pairs) || Pairs.length === 0) return null
    const Sorted = Pairs
        .filter(Pair =>
            Pair &&
            Number.isInteger(Pair.SrcEp) &&
            Number.isInteger(Pair.Season) && Pair.Season >= 0 &&
            Number.isInteger(Pair.Episode) && Pair.Episode >= 1
        )
        .sort((A, B) => A.SrcEp - B.SrcEp)

    if (Sorted.length === 0) return null

    const Segments = []
    for (const Pair of Sorted) {
        const Prev = Segments[Segments.length - 1]
        if (
            Prev &&
            Prev.Season === Pair.Season &&
            Prev._LastSrc !== null &&
            Pair.SrcEp === Prev._LastSrc + 1 &&
            Prev.End !== null &&
            Pair.Episode === Prev.End + 1
        ) {
            Prev.End = Pair.Episode
            Prev._LastSrc = Pair.SrcEp
        } else if (Prev && Prev._LastSrc === Pair.SrcEp) {
            continue
        } else {
            Segments.push({ Season: Pair.Season, Start: Pair.Episode, End: Pair.Episode, _LastSrc: Pair.SrcEp })
        }
    }

    return Segments.map(({ Season, Start, End }) => ({ Season, Start, End }))
}

/**
 * Merges back-to-back segments for the same Season when they repeat, touch,
 * or overlap going forward. Leaves gaps, season switches, and reversed
 * broadcast-order segments untouched.
 */
export function MergeAdjacentSeasonSegments(Segments) {
    if (!Array.isArray(Segments) || Segments.length < 2) return Segments
    const Merged = []
    for (const Cur of Segments) {
        if (!Cur) continue
        const Prev = Merged[Merged.length - 1]
        const SameSeason =
            Prev &&
            Prev.Season === Cur.Season &&
            Prev.Start !== null &&
            Cur.Start !== null
        const CanMerge =
            SameSeason &&
            Cur.Start >= Prev.Start &&
            (Prev.End === null || Cur.Start <= Prev.End + 1)
        if (CanMerge) {
            Prev.End = (Prev.End === null || Cur.End === null) ? null : Math.max(Prev.End, Cur.End)
        } else {
            Merged.push({ ...Cur })
        }
    }
    return Merged
}

function BuildOrderedAnibridgeSegments(RawEntries) {
    if (!RawEntries || RawEntries.length === 0) return null
    const Expanded = []
    for (const Item of RawEntries) {
        const SrcParts = ParseAnibridgeRangeParts(Item.Lhs)
        const DstParts = ParseAnibridgeRangeParts(Item.Rhs)
        if (SrcParts.length === 0 || DstParts.length === 0) continue

        if (SrcParts.length === DstParts.length) {
            for (let I = 0; I < SrcParts.length; I++) {
                Expanded.push({
                    SrcStart: SrcParts[I].Start,
                    SrcEnd: SrcParts[I].End,
                    Season: Item.Season,
                    Start: DstParts[I].Start,
                    End: DstParts[I].End
                })
            }
        } else {
            const SrcMin = Math.min(...SrcParts.map(Part => Part.Start))
            const SrcMax = SrcParts.some(Part => Part.End === null) ? null : Math.max(...SrcParts.map(Part => Part.End))
            const DstMin = Math.min(...DstParts.map(Part => Part.Start))
            const DstMax = DstParts.some(Part => Part.End === null) ? null : Math.max(...DstParts.map(Part => Part.End))
            Expanded.push({
                SrcStart: SrcMin,
                SrcEnd: SrcMax,
                Season: Item.Season,
                Start: DstMin,
                End: DstMax
            })
        }
    }

    if (Expanded.length === 0) return null
    Expanded.sort((A, B) => A.SrcStart - B.SrcStart || (A.SrcEnd ?? Infinity) - (B.SrcEnd ?? Infinity))

    const Segments = []
    for (const Cur of Expanded) {
        const Prev = Segments[Segments.length - 1]
        if (
            Prev &&
            Prev.Season === Cur.Season &&
            Prev._SrcEnd !== null &&
            Cur.SrcStart === Prev._SrcEnd + 1 &&
            Prev.End !== null &&
            Cur.Start === Prev.End + 1
        ) {
            Prev.End = Cur.End
            Prev._SrcEnd = Cur.SrcEnd
        } else {
            Segments.push({
                Season: Cur.Season,
                Start: Cur.Start,
                End: Cur.End,
                _SrcEnd: Cur.SrcEnd
            })
        }
    }

    return Segments.map(({ Season, Start, End }) => ({ Season, Start, End }))
}

function ParseXmlAttrs(AttrString) {
    const Attrs = {}
    const Re = /([a-zA-Z0-9_:-]+)="([^"]*)"/g
    let Match
    while ((Match = Re.exec(AttrString)) !== null) {
        Attrs[Match[1]] = Match[2]
    }
    return Attrs
}

function ParseXmlInt(Value) {
    if (Value === undefined || Value === null || Value === '') return null
    const Num = Number(Value)
    return Number.isInteger(Num) ? Num : null
}

function ParseXmlSeason(Value) {
    if (Value === undefined || Value === null || Value === '') return null
    if (Value.toLowerCase() === 'a') return 'a'
    return ParseXmlInt(Value)
}

function ParseXmlPairList(Body) {
    const Pairs = []
    if (!Body) return Pairs
    for (const Token of Body.split(';')) {
        const Trimmed = Token.trim()
        if (!Trimmed) continue
        const [SrcStr, DstStr] = Trimmed.split('-')
        const Src = ParseXmlInt(SrcStr)
        const Dst = ParseXmlInt(DstStr)
        if (Src !== null && Dst !== null) Pairs.push({ Src, Dst })
    }
    return Pairs
}

function ParseAnimeListsXml(XmlText) {
    const ByAnidb = new Map()
    if (!XmlText) return ByAnidb
    const AnimeRe = /<anime\b([^>]*)>([\s\S]*?)<\/anime>/g
    let Match

    while ((Match = AnimeRe.exec(XmlText)) !== null) {
        const Attrs = ParseXmlAttrs(Match[1] || '')
        const Body = Match[2] || ''
        const AnidbId = ToPositiveInt(Attrs.anidbid)
        if (AnidbId === null) continue

        const MappingListMatch = Body.match(/<mapping-list>([\s\S]*?)<\/mapping-list>/)
        const Rules = []
        if (MappingListMatch) {
            const RuleRe = /<mapping\b([^>]*?)(?:\/>|>([\s\S]*?)<\/mapping>)/g
            let RuleMatch
            while ((RuleMatch = RuleRe.exec(MappingListMatch[1])) !== null) {
                const RAttrs = ParseXmlAttrs(RuleMatch[1] || '')
                Rules.push({
                    AnidbSeason: ParseXmlInt(RAttrs.anidbseason),
                    TvdbSeason: ParseXmlSeason(RAttrs.tvdbseason),
                    TmdbSeason: ParseXmlSeason(RAttrs.tmdbseason),
                    Start: ParseXmlInt(RAttrs.start),
                    End: ParseXmlInt(RAttrs.end),
                    Offset: ParseXmlInt(RAttrs.offset) ?? 0,
                    Pairs: ParseXmlPairList((RuleMatch[2] || '').trim())
                })
            }
        }

        ByAnidb.set(AnidbId, {
            AnidbId,
            TvdbId: ToPositiveInt(Attrs.tvdbid),
            DefaultTvdbSeason: ParseXmlSeason(Attrs.defaulttvdbseason),
            EpisodeOffset: ParseXmlInt(Attrs.episodeoffset) ?? 0,
            TmdbTvId: ToPositiveInt(Attrs.tmdbtv),
            TmdbSeason: ParseXmlSeason(Attrs.tmdbseason),
            TmdbOffset: ParseXmlInt(Attrs.tmdboffset) ?? 0,
            Rules
        })
    }

    return ByAnidb
}

function ResolveXmlRegularEpisode(XmlEntry, Target, EpNum) {
    if (!XmlEntry) return null
    const SeasonField = Target === 'tmdb' ? 'TmdbSeason' : 'TvdbSeason'

    for (const Rule of XmlEntry.Rules) {
        if (Rule.AnidbSeason !== 1) continue
        const DstSeason = Rule[SeasonField]
        if (typeof DstSeason !== 'number' || DstSeason < 0) continue
        for (const Pair of Rule.Pairs) {
            if (Pair.Src === EpNum) {
                return Pair.Dst > 0 ? { Season: DstSeason, Episode: Pair.Dst } : null
            }
        }
    }

    for (const Rule of XmlEntry.Rules) {
        if (Rule.AnidbSeason !== 1) continue
        const DstSeason = Rule[SeasonField]
        if (typeof DstSeason !== 'number' || DstSeason < 0 || Rule.Start === null) continue
        if (EpNum >= Rule.Start && (Rule.End === null || EpNum <= Rule.End)) {
            const Ep = EpNum + Rule.Offset
            return Ep >= 1 ? { Season: DstSeason, Episode: Ep } : null
        }
    }

    const DefaultSeason = Target === 'tmdb' ? XmlEntry.TmdbSeason : XmlEntry.DefaultTvdbSeason
    const GlobalOffset = Target === 'tmdb' ? XmlEntry.TmdbOffset : XmlEntry.EpisodeOffset
    if (typeof DefaultSeason === 'number' && DefaultSeason >= 0) {
        const Ep = EpNum + GlobalOffset
        return Ep >= 1 ? { Season: DefaultSeason, Episode: Ep } : null
    }
    return null
}

function BuildOrderedSegmentsFromAnimap(AnimapEntry, AnimapAnimeById) {
    if (!AnimapEntry?.parts?.length) return { TvdbSegments: null, MaxRegularEp: 0, TvdbId: null }
    const Pairs = []
    let MaxRegularEp = 0
    let TvdbId = null

    for (const Part of AnimapEntry.parts) {
        if (Part.kind !== 'regular') continue
        const Anime = AnimapAnimeById.get(Part.anidb_id)
        if (!Anime) continue
        if (TvdbId === null && Number.isInteger(Anime.tvdb_id) && Anime.tvdb_id > 0) {
            TvdbId = Anime.tvdb_id
        }
        const PartStart = Part.start ?? -Infinity
        const PartEnd = Part.end ?? Infinity

        for (const Block of Anime.episodes || []) {
            if (Block.kind !== 'regular') continue
            const OverlapStart = Math.max(Block.start, PartStart)
            const OverlapEnd = Math.min(Block.end, PartEnd)
            if (OverlapStart > OverlapEnd) continue
            if (OverlapEnd > MaxRegularEp) MaxRegularEp = OverlapEnd

            const TvdbEntry = Array.isArray(Block.tvdb) && Block.tvdb.length > 0 ? Block.tvdb[0] : null
            if (!TvdbEntry || !Number.isInteger(TvdbEntry.season) || TvdbEntry.season < 0) continue

            for (let SrcEp = OverlapStart; SrcEp <= OverlapEnd; SrcEp++) {
                const BlockOffset = SrcEp - Block.start
                const TvdbEp = TvdbEntry.episode + BlockOffset
                if (Number.isInteger(TvdbEp) && TvdbEp >= 1) {
                    Pairs.push({ SrcEp, Season: TvdbEntry.season, Episode: TvdbEp })
                }
            }
        }
    }

    return {
        TvdbSegments: CompressOrderedEpisodePairs(Pairs),
        MaxRegularEp,
        TvdbId
    }
}

function BuildOrderedSegmentsFromXml(XmlEntry, Target, MaxEpHint = 0) {
    if (!XmlEntry) return null
    const SeasonField = Target === 'tmdb' ? 'TmdbSeason' : 'TvdbSeason'
    let MaxEp = MaxEpHint || 0
    let HasRule = false

    for (const Rule of XmlEntry.Rules) {
        if (Rule.AnidbSeason !== 1) continue
        const DstSeason = Rule[SeasonField]
        if (typeof DstSeason !== 'number' || DstSeason < 0) continue
        HasRule = true
        if (Rule.End !== null && Rule.End > MaxEp) MaxEp = Rule.End
        if (Rule.Start !== null && Rule.Start > MaxEp) MaxEp = Rule.Start
        for (const Pair of Rule.Pairs) {
            if (Pair.Src > MaxEp) MaxEp = Pair.Src
        }
    }

    if (MaxEp > 0) {
        const Pairs = []
        for (let Ep = 1; Ep <= MaxEp; Ep++) {
            const Resolved = ResolveXmlRegularEpisode(XmlEntry, Target, Ep)
            if (Resolved) Pairs.push({ SrcEp: Ep, Season: Resolved.Season, Episode: Resolved.Episode })
        }
        const Compressed = CompressOrderedEpisodePairs(Pairs)
        if (Compressed) return Compressed
    }

    if (!HasRule) {
        const DefaultSeason = Target === 'tmdb' ? XmlEntry.TmdbSeason : XmlEntry.DefaultTvdbSeason
        const GlobalOffset = Target === 'tmdb' ? XmlEntry.TmdbOffset : XmlEntry.EpisodeOffset
        if (typeof DefaultSeason === 'number' && DefaultSeason >= 0) {
            return [{ Season: DefaultSeason, Start: Math.max(1, 1 + GlobalOffset), End: null }]
        }
    }

    return null
}

function ExtractAnibridgeEpisodeSegments(SubMap) {
    if (!SubMap || typeof SubMap !== 'object') {
        return { TmdbShowId: null, TmdbSegments: null, TvdbShowId: null, TvdbSegments: null }
    }

    let TmdbShowId = null
    let TvdbShowId = null
    const TmdbRangeEntries = []
    const TvdbRangeEntries = []

    const SubEntries = Object.entries(SubMap).sort(([A], [B]) => A.localeCompare(B))
    for (const [SubKey, RangeObj] of SubEntries) {
        const Parts = SubKey.split(':')
        const Prefix = Parts[0]
        if (Prefix !== 'tmdb_show' && Prefix !== 'tvdb_show') continue

        const ShowId = ToPositiveInt(Parts[1])
        const SeasonMatch = Parts[2]?.match(/^s(\d+)$/i)
        if (ShowId === null || !SeasonMatch || !RangeObj || typeof RangeObj !== 'object') continue

        const Season = Number(SeasonMatch[1])
        if (Prefix === 'tmdb_show') {
            if (TmdbShowId === null) TmdbShowId = ShowId
            if (ShowId === TmdbShowId) {
                for (const [Lhs, Rhs] of Object.entries(RangeObj)) {
                    TmdbRangeEntries.push({ Season, Lhs, Rhs })
                }
            }
        } else {
            if (TvdbShowId === null) TvdbShowId = ShowId
            if (ShowId === TvdbShowId) {
                for (const [Lhs, Rhs] of Object.entries(RangeObj)) {
                    TvdbRangeEntries.push({ Season, Lhs, Rhs })
                }
            }
        }
    }

    return {
        TmdbShowId,
        TmdbSegments: BuildOrderedAnibridgeSegments(TmdbRangeEntries),
        TvdbShowId,
        TvdbSegments: BuildOrderedAnibridgeSegments(TvdbRangeEntries)
    }
}

/**
 * Applies ordered TvdbSeason and TmdbSeason segments.
 * TVDB order: animap -> Anime-Lists XML -> Fribb -> AniBridge fallback.
 * TMDB order: Anime-Lists XML -> Fribb -> AniBridge fallback.
 * Movies are skipped because they do not use season mappings.
 */
export function ApplyOrderedSeasonSegments(Entries, AnimapData, XmlText, AnibridgeData = null) {
    const AnimapByAl = new Map()
    const AnimapByMal = new Map()
    const AnimapByAnidb = new Map()
    const AnimapAnimeById = new Map()

    if (AnimapData) {
        for (const AnimeItem of AnimapData.anime || []) {
            AnimapAnimeById.set(AnimeItem.anidb_id, AnimeItem)
        }
        for (const AnimapItem of AnimapData.entries || []) {
            if (AnimapItem.anilist_id) AnimapByAl.set(AnimapItem.anilist_id, AnimapItem)
            for (const MalId of AnimapItem.ids?.mal || []) {
                if (!AnimapByMal.has(MalId)) AnimapByMal.set(MalId, AnimapItem)
            }
            for (const AdbId of AnimapItem.ids?.anidb || []) {
                if (!AnimapByAnidb.has(AdbId)) AnimapByAnidb.set(AdbId, AnimapItem)
            }
        }
    }

    const XmlByAnidb = ParseAnimeListsXml(XmlText)
    const HasAnibridge = AnibridgeData && typeof AnibridgeData === 'object'
    let TvdbFromAnimap = 0
    let TvdbFromXml = 0
    let TvdbFromFribb = 0
    let TvdbFromAnibridge = 0
    let TmdbFromXml = 0
    let TmdbFromFribb = 0
    let TmdbFromAnibridge = 0

    for (const Entry of Entries) {
        if (Entry.Type === 'Movie') continue

        const AnimapEntry =
            (Entry.AniListId && AnimapByAl.get(Entry.AniListId)) ||
            (Entry.MyAnimeListId && AnimapByMal.get(Entry.MyAnimeListId)) ||
            (Entry.AniDbId && AnimapByAnidb.get(Entry.AniDbId)) ||
            null

        const XmlEntry = Entry.AniDbId ? XmlByAnidb.get(Entry.AniDbId) : null
        let MaxRegularEp = 0
        let TvdbSet = false
        let TmdbSet = false

        if (AnimapEntry) {
            const { TvdbSegments, MaxRegularEp: AnimapMax, TvdbId } = BuildOrderedSegmentsFromAnimap(AnimapEntry, AnimapAnimeById)
            MaxRegularEp = AnimapMax
            const TvdbCompatible = !Entry.TvdbId || !TvdbId || Entry.TvdbId === TvdbId
            if (TvdbSegments && TvdbCompatible) {
                Entry.TvdbSeason = TvdbSegments
                TvdbFromAnimap++
                TvdbSet = true
            }
        }

        if (XmlEntry) {
            const CurrentTvdb = Entry._Meta?.TvdbShowId ?? Entry.TvdbId
            const XmlTvdbCompatible = !CurrentTvdb || !XmlEntry.TvdbId || CurrentTvdb === XmlEntry.TvdbId
            if (XmlTvdbCompatible && !TvdbSet) {
                const XmlTvdbSegments = BuildOrderedSegmentsFromXml(XmlEntry, 'tvdb', MaxRegularEp)
                if (XmlTvdbSegments) {
                    Entry.TvdbSeason = XmlTvdbSegments
                    TvdbFromXml++
                    TvdbSet = true
                }
            }

            const CurrentTmdb = Entry._Meta?.TmdbShowId ?? Entry.TmdbId
            const XmlTmdbCompatible = !CurrentTmdb || !XmlEntry.TmdbTvId || CurrentTmdb === XmlEntry.TmdbTvId
            if (XmlTmdbCompatible && XmlEntry.TmdbTvId) {
                const XmlTmdbSegments = BuildOrderedSegmentsFromXml(XmlEntry, 'tmdb', MaxRegularEp)
                if (XmlTmdbSegments) {
                    Entry.TmdbSeason = XmlTmdbSegments
                    TmdbFromXml++
                    TmdbSet = true
                }
            }
        }

        const HasFribbTvdb = !TvdbSet && Array.isArray(Entry.TvdbSeason) && Entry.TvdbSeason.length > 0
        const HasFribbTmdb = !TmdbSet && Array.isArray(Entry.TmdbSeason) && Entry.TmdbSeason.length > 0
        if (HasFribbTvdb) TvdbFromFribb++
        if (HasFribbTmdb) TmdbFromFribb++

        const NeedsTvdb = !TvdbSet && !HasFribbTvdb
        const NeedsTmdb = !TmdbSet && !HasFribbTmdb

        if (HasAnibridge && (NeedsTvdb || NeedsTmdb)) {
            const AbSub =
                (Entry.AniListId && AnibridgeData[`anilist:${Entry.AniListId}`]) ||
                (Entry.MyAnimeListId && AnibridgeData[`mal:${Entry.MyAnimeListId}`]) ||
                (Entry.AniDbId && AnibridgeData[`anidb:${Entry.AniDbId}:R`]) ||
                null

            if (AbSub) {
                const { TmdbShowId, TmdbSegments, TvdbShowId, TvdbSegments } = ExtractAnibridgeEpisodeSegments(AbSub)
                const CurrentTvdb = Entry._Meta?.TvdbShowId ?? Entry.TvdbId
                const AbTvdbCompatible = !CurrentTvdb || !TvdbShowId || CurrentTvdb === TvdbShowId
                if (NeedsTvdb && TvdbSegments && AbTvdbCompatible) {
                    Entry.TvdbSeason = TvdbSegments
                    TvdbFromAnibridge++
                }

                const CurrentTmdb = Entry._Meta?.TmdbShowId ?? Entry.TmdbId
                const AbTmdbCompatible = !CurrentTmdb || !TmdbShowId || CurrentTmdb === TmdbShowId
                if (NeedsTmdb && TmdbSegments && AbTmdbCompatible) {
                    Entry.TmdbSeason = TmdbSegments
                    TmdbFromAnibridge++
                }
            }
        }
    }

    console.log(`Ordered season segments updated: TVDB=${TvdbFromAnimap} (animap) + ${TvdbFromXml} (XML) + ${TvdbFromFribb} (Fribb) + ${TvdbFromAnibridge} (AniBridge), TMDB=${TmdbFromXml} (XML) + ${TmdbFromFribb} (Fribb) + ${TmdbFromAnibridge} (AniBridge).`)
}

// --- Ongoing schedule helpers (AnimeSchedules sub.json) ---

/**
 * Collects AniList IDs listed in AnimeSchedules sub.json ({ AniListId, MyAnimeListId, Sub }, skipping trailing LastUpdated).
 */
export function CollectOngoingAniListIds(SubList) {
    const OngoingIds = new Set()
    if (!Array.isArray(SubList)) return OngoingIds
    for (const Item of SubList) {
        if (!Item || typeof Item !== 'object' || 'LastUpdated' in Item) continue
        const AlId = ToPositiveInt(Item.AniListId)
        if (AlId !== null) OngoingIds.add(AlId)
    }
    return OngoingIds
}

export function ApplyOngoingOpenEnds(Entries, OngoingAnilistIds) {
    if (!OngoingAnilistIds || OngoingAnilistIds.size === 0) return { Matched: 0, TvdbUpdated: 0, TmdbUpdated: 0 }
    let Matched = 0
    let TvdbUpdated = 0
    let TmdbUpdated = 0

    for (const Entry of Entries) {
        if (Entry.Type === 'Movie') continue
        const AlId = ToPositiveInt(Entry.AniListId)
        if (AlId === null || !OngoingAnilistIds.has(AlId)) continue
        Matched++

        if (Array.isArray(Entry.TvdbSeason) && Entry.TvdbSeason.length > 0) {
            const LastIdx = Entry.TvdbSeason.length - 1
            if (Entry.TvdbSeason[LastIdx].End !== null) {
                Entry.TvdbSeason = [
                    ...Entry.TvdbSeason.slice(0, LastIdx),
                    { ...Entry.TvdbSeason[LastIdx], End: null }
                ]
                TvdbUpdated++
            }
        }

        if (Array.isArray(Entry.TmdbSeason) && Entry.TmdbSeason.length > 0) {
            const LastIdx = Entry.TmdbSeason.length - 1
            if (Entry.TmdbSeason[LastIdx].End !== null) {
                Entry.TmdbSeason = [
                    ...Entry.TmdbSeason.slice(0, LastIdx),
                    { ...Entry.TmdbSeason[LastIdx], End: null }
                ]
                TmdbUpdated++
            }
        }
    }

    console.log(`Ongoing schedules matched (AniList ID only): ${Matched} entries (TVDB End->null: ${TvdbUpdated}, TMDB End->null: ${TmdbUpdated}).`)
    return { Matched, TvdbUpdated, TmdbUpdated }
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
        _Meta: {
            TmdbShowId: null,
            TmdbMovieId: null,
            TvdbShowId: null,
            TvdbMovieId: null,
            FribbType: null
        }
    }
}

/**
 * Holds all mapping records while merging sources and consolidates
 * conflict-free duplicate rows across all unique IDs.
 */
export class MappingStore {
    Entries = []
    Indexes = new Map(UNIQUE_ID_KEYS.map(Key => [Key, new Map()]))
    SecondaryQueue = []

    QueueSecondary(Candidate) {
        if (!Candidate || Candidate.AniListId !== null || Candidate.MyAnimeListId !== null) return
        if (SECONDARY_UNIQUE_KEYS.some(Key => Candidate[Key] !== null && Candidate[Key] !== undefined)) {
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

    FindMatch(Candidate, AllowedKeys = CORE_MATCH_KEYS) {
        for (const Key of AllowedKeys) {
            const Val = Candidate[Key]
            if (Val === null || Val === undefined) continue
            const Found = this.Indexes.get(Key).get(Val)
            if (Found && !this.HasConflict(Found, Candidate)) {
                return Found
            }
        }
        return null
    }

    IndexRecord(Record) {
        for (const Key of UNIQUE_ID_KEYS) {
            const Val = Record[Key]
            if (Val !== null && Val !== undefined) {
                const IndexMap = this.Indexes.get(Key)
                if (!IndexMap.has(Val)) {
                    IndexMap.set(Val, Record)
                }
            }
        }
    }

    Merge(Candidate, { MatchKeys = CORE_MATCH_KEYS, CreateIfMissing = true } = {}) {
        let Target = this.FindMatch(Candidate, MatchKeys)
        if (!Target) {
            if (!CreateIfMissing) return null
            Target = CreateEmptyRecord()
            this.Entries.push(Target)
        }

        const ScalarFields = [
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

        for (const Field of ScalarFields) {
            if (Target[Field] === null && Candidate[Field] !== null && Candidate[Field] !== undefined) {
                Target[Field] = Candidate[Field]
            }
        }

        if (Target.TvdbSeason === null && Candidate.TvdbSeason !== null && Candidate.TvdbSeason !== undefined) {
            Target.TvdbSeason = Candidate.TvdbSeason
        }
        if (Target.TmdbSeason === null && Candidate.TmdbSeason !== null && Candidate.TmdbSeason !== undefined) {
            Target.TmdbSeason = Candidate.TmdbSeason
        }

        if (Candidate._Meta) {
            for (const MetaKey of ['TmdbShowId', 'TmdbMovieId', 'TvdbShowId', 'TvdbMovieId', 'FribbType']) {
                if (Target._Meta[MetaKey] === null && Candidate._Meta[MetaKey] !== null && Candidate._Meta[MetaKey] !== undefined) {
                    Target._Meta[MetaKey] = Candidate._Meta[MetaKey]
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
        const CountFields = Rec => {
            let Score = 0
            for (const Key of Object.keys(Rec)) {
                if (Key === '_Meta') continue
                if (Rec[Key] !== null && Rec[Key] !== undefined) Score++
            }
            return Score
        }

        const MergeInto = (Keep, Drop) => {
            for (const Field of Object.keys(Keep)) {
                if (Field === '_Meta') continue
                if (Keep[Field] === null && Drop[Field] !== null && Drop[Field] !== undefined) {
                    Keep[Field] = Drop[Field]
                }
            }
            if (Drop._Meta) {
                for (const MetaKey of ['TmdbShowId', 'TmdbMovieId', 'TvdbShowId', 'TvdbMovieId', 'FribbType']) {
                    if (Keep._Meta[MetaKey] === null && Drop._Meta[MetaKey] !== null && Drop._Meta[MetaKey] !== undefined) {
                        Keep._Meta[MetaKey] = Drop._Meta[MetaKey]
                    }
                }
            }
        }

        const Removed = new Set()
        let MergedCount = 0
        let PassMerged = true

        while (PassMerged) {
            PassMerged = false
            const IndicesByKeyVal = new Map(CORE_MATCH_KEYS.map(Key => [Key, new Map()]))
            const AddIdx = (Rec, Idx) => {
                for (const Key of CORE_MATCH_KEYS) {
                    const Val = Rec[Key]
                    if (Val === null || Val === undefined) continue
                    const IndexMap = IndicesByKeyVal.get(Key)
                    let List = IndexMap.get(Val)
                    if (!List) {
                        List = []
                        IndexMap.set(Val, List)
                    }
                    if (!List.includes(Idx)) List.push(Idx)
                }
            }

            for (let I = 0; I < this.Entries.length; I++) {
                if (Removed.has(I)) continue
                const Rec = this.Entries[I]
                let TargetIdx = null

                for (const Key of CORE_MATCH_KEYS) {
                    const Val = Rec[Key]
                    if (Val === null || Val === undefined) continue
                    const ExistingList = IndicesByKeyVal.get(Key).get(Val)
                    if (!ExistingList) continue
                    for (const ExistingIdx of ExistingList) {
                        if (ExistingIdx !== I && !Removed.has(ExistingIdx) && !this.HasConflict(this.Entries[ExistingIdx], Rec)) {
                            TargetIdx = ExistingIdx
                            break
                        }
                    }
                    if (TargetIdx !== null) break
                }

                if (TargetIdx !== null) {
                    const A = this.Entries[TargetIdx]
                    const B = Rec
                    if (CountFields(B) > CountFields(A)) {
                        MergeInto(B, A)
                        Removed.add(TargetIdx)
                        AddIdx(B, I)
                    } else {
                        MergeInto(A, B)
                        Removed.add(I)
                        AddIdx(A, TargetIdx)
                    }
                    MergedCount++
                    PassMerged = true
                    continue
                }

                AddIdx(Rec, I)
            }
        }

        if (MergedCount > 0) {
            this.Entries = this.Entries.filter((_, Idx) => !Removed.has(Idx))
            this.Indexes = new Map(UNIQUE_ID_KEYS.map(Key => [Key, new Map()]))
            for (const Rec of this.Entries) {
                this.IndexRecord(Rec)
            }
        }

        return MergedCount
    }

    /**
     * Safely enriches existing AniList/MAL entries using queued records that have
     * neither AniListId nor MyAnimeListId. Matches across all 17 secondary unique
     * IDs (never show-level IDs) only when a value belongs to strictly 1 entry
     * and all matching IDs agree on the exact same row (CreateIfMissing: false).
     */
    EnrichBySecondaryIds() {
        if (this.SecondaryQueue.length === 0) {
            return { EnrichedEntries: 0, FilledFields: 0, Skipped: 0 }
        }

        const UniqueMap = new Map(SECONDARY_UNIQUE_KEYS.map(Key => [Key, new Map()]))
        const CountsMap = new Map(SECONDARY_UNIQUE_KEYS.map(Key => [Key, new Map()]))
        for (const Rec of this.Entries) {
            for (const Key of SECONDARY_UNIQUE_KEYS) {
                const Val = Rec[Key]
                if (Val === null || Val === undefined) continue
                const CountMap = CountsMap.get(Key)
                const Count = (CountMap.get(Val) || 0) + 1
                CountMap.set(Val, Count)
                if (Count === 1) {
                    UniqueMap.get(Key).set(Val, Rec)
                } else {
                    UniqueMap.get(Key).delete(Val)
                }
            }
        }

        const FillFields = [
            ...SECONDARY_UNIQUE_KEYS,
            'TmdbId',
            'TvdbId',
            'ImdbId',
            'TraktId',
            'ShoboiId'
        ]

        const EnrichedSet = new Set()
        let FilledFields = 0
        let Skipped = 0

        for (const Cand of this.SecondaryQueue) {
            if (Cand.AniListId !== null || Cand.MyAnimeListId !== null) continue

            const MatchedTargets = new Set()
            let Ambiguous = false

            for (const Key of SECONDARY_UNIQUE_KEYS) {
                const Val = Cand[Key]
                if (Val === null || Val === undefined) continue
                const Count = CountsMap.get(Key).get(Val) || 0
                if (Count > 1) {
                    Ambiguous = true
                    break
                }
                if (Count === 1) {
                    MatchedTargets.add(UniqueMap.get(Key).get(Val))
                }
            }

            if (Ambiguous || MatchedTargets.size !== 1) {
                if (Ambiguous || MatchedTargets.size > 1) Skipped++
                continue
            }

            const Target = MatchedTargets.values().next().value
            let ChangedHere = 0
            for (const Field of FillFields) {
                if (Target[Field] === null && Cand[Field] !== null && Cand[Field] !== undefined) {
                    Target[Field] = Cand[Field]
                    ChangedHere++
                }
            }
            if (Cand._Meta && Target._Meta) {
                for (const MetaKey of ['TmdbShowId', 'TmdbMovieId', 'TvdbShowId', 'TvdbMovieId', 'FribbType']) {
                    if (Target._Meta[MetaKey] === null && Cand._Meta[MetaKey] !== null && Cand._Meta[MetaKey] !== undefined) {
                        Target._Meta[MetaKey] = Cand._Meta[MetaKey]
                    }
                }
            }

            if (ChangedHere > 0) {
                EnrichedSet.add(Target)
                FilledFields += ChangedHere
                for (const Key of SECONDARY_UNIQUE_KEYS) {
                    const Val = Target[Key]
                    if (Val === null || Val === undefined) continue
                    const CountMap = CountsMap.get(Key)
                    if (!CountMap.has(Val)) {
                        CountMap.set(Val, 1)
                        UniqueMap.get(Key).set(Val, Target)
                    }
                }
            }
        }

        if (FilledFields > 0) {
            RebuildStoreIndexes(this)
        }
        this.SecondaryQueue = []

        console.log(`Secondary-ID enrichment (no AL/MAL in source): enriched ${EnrichedSet.size} entries (+${FilledFields} missing fields), skipped ${Skipped} ambiguous/conflicting candidates.`)
        return { EnrichedEntries: EnrichedSet.size, FilledFields, Skipped }
    }
}

// --- Upstream source processors (merged in priority order) ---

function BuildFribbOffsetMap(FribbList, IdExtractor, SeasonExtractor, OffsetExtractor) {
    const Groups = new Map()

    for (let I = 0; I < FribbList.length; I++) {
        const Item = FribbList[I]
        const MediaId = IdExtractor(Item)
        const SeasonNum = SeasonExtractor(Item)
        if (MediaId === null || SeasonNum === null) continue
        const GroupKey = `${MediaId}:${SeasonNum}`
        if (!Groups.has(GroupKey)) Groups.set(GroupKey, [])
        Groups.get(GroupKey).push({
            Index: I,
            Season: SeasonNum,
            RawOffset: OffsetExtractor(Item)
        })
    }

    const ResultByIndex = new Map()
    for (const Items of Groups.values()) {
        const HasAnyOffset = Items.some(EntryItem => EntryItem.RawOffset !== null)
        if (!HasAnyOffset) {
            for (const EntryItem of Items) {
                ResultByIndex.set(EntryItem.Index, [{ Season: EntryItem.Season, Start: null, End: null }])
            }
            continue
        }

        const WithEffective = Items
            .map(EntryItem => ({ ...EntryItem, EffectiveOffset: EntryItem.RawOffset ?? 0 }))
            .sort((A, B) => A.EffectiveOffset - B.EffectiveOffset)

        for (let Idx = 0; Idx < WithEffective.length; Idx++) {
            const Current = WithEffective[Idx]
            const Start = Current.EffectiveOffset + 1
            let End = null
            for (let NextIdx = Idx + 1; NextIdx < WithEffective.length; NextIdx++) {
                if (WithEffective[NextIdx].EffectiveOffset > Current.EffectiveOffset) {
                    End = WithEffective[NextIdx].EffectiveOffset
                    break
                }
            }
            ResultByIndex.set(Current.Index, [{ Season: Current.Season, Start, End }])
        }
    }

    return ResultByIndex
}

function ExtractFribbTmdbId(Item) {
    const TmdbObj = Item?.themoviedb_id
    if (!TmdbObj || typeof TmdbObj !== 'object') return null
    if (TmdbObj.tv !== undefined && TmdbObj.tv !== null) {
        return ToPositiveInt(Array.isArray(TmdbObj.tv) ? TmdbObj.tv[0] : TmdbObj.tv)
    }
    if (TmdbObj.movie !== undefined && TmdbObj.movie !== null) {
        return ToPositiveInt(Array.isArray(TmdbObj.movie) ? TmdbObj.movie[0] : TmdbObj.movie)
    }
    return null
}

function ExtractFribbImdbId(Item) {
    if (Array.isArray(Item?.imdb_id)) return ToNonEmptyString(Item.imdb_id[0])
    return ToNonEmptyString(Item?.imdb_id)
}

function ExtractNonNegativeInt(Value) {
    if (Value === null || Value === undefined || Value === '') return null
    const Num = Number(Value)
    return Number.isInteger(Num) && Num >= 0 ? Num : null
}

/**
 * Merges Fribb anime-lists IDs, types, and fallback season offsets.
 */
export function ProcessFribbMappings(Store, FribbList) {
    const TvdbSeasonByIndex = BuildFribbOffsetMap(
        FribbList,
        Item => ToPositiveInt(Item.tvdb_id),
        Item => ExtractNonNegativeInt(Item.season?.tvdb),
        Item => ExtractNonNegativeInt(Item.episode_offset?.tvdb)
    )

    const TmdbSeasonByIndex = BuildFribbOffsetMap(
        FribbList,
        Item => ExtractFribbTmdbId(Item),
        Item => ExtractNonNegativeInt(Item.season?.tmdb),
        Item => ExtractNonNegativeInt(Item.episode_offset?.tmdb)
    )

    for (let I = 0; I < FribbList.length; I++) {
        const Item = FribbList[I]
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
        Candidate._Meta.FribbType = NormalizeType(Item.type)
        Candidate.TvdbSeason = TvdbSeasonByIndex.get(I) ?? null
        Candidate.TmdbSeason = TmdbSeasonByIndex.get(I) ?? null

        if (Item.themoviedb_id?.movie !== undefined) {
            Candidate._Meta.TmdbMovieId = Candidate.TmdbId
        } else if (Item.themoviedb_id?.tv !== undefined) {
            Candidate._Meta.TmdbShowId = Candidate.TmdbId
        }

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) {
            Store.QueueSecondary(Candidate)
            continue
        }

        Store.Merge(Candidate, { MatchKeys: CORE_MATCH_KEYS })
    }
}

/**
 * Merges extra cross-platform IDs from AnimeAPI.
 */
export function ProcessAnimeApiMappings(Store, ApiList) {
    for (const Item of ApiList) {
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
            Candidate._Meta.TmdbMovieId = Candidate.TmdbId
        } else if (Item.themoviedb_type === 'tv') {
            Candidate._Meta.TmdbShowId = Candidate.TmdbId
        }

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) {
            Store.QueueSecondary(Candidate)
            continue
        }

        Store.Merge(Candidate, { MatchKeys: CORE_MATCH_KEYS })
    }
}

/**
 * Merges missing AniList, MyAnimeList, Annict, and Shoboi ID bridges from ARM.
 */
export function ProcessArmMappings(Store, ArmList) {
    if (!Array.isArray(ArmList)) return

    for (const Item of ArmList) {
        const Candidate = CreateEmptyRecord()
        Candidate.AniListId = ToPositiveInt(Item.anilist_id)
        Candidate.MyAnimeListId = ToPositiveInt(Item.mal_id)
        Candidate.AnnictId = ToPositiveInt(Item.annict_id)
        Candidate.ShoboiId = ToPositiveInt(Item.syobocal_tid)

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) continue

        Store.Merge(Candidate, { MatchKeys: ['AniListId', 'MyAnimeListId'] })
    }
}

/**
 * Fills missing existing IDs from Kometa Anime-IDs without adding new entries.
 */
export function ProcessKometaMappings(Store, KometaData) {
    if (!KometaData || typeof KometaData !== 'object') return

    for (const [AnidbStr, Item] of Object.entries(KometaData)) {
        if (!Item || typeof Item !== 'object') continue
        const Candidate = CreateEmptyRecord()
        Candidate.AniDbId = ToPositiveInt(AnidbStr)
        Candidate.AniListId = ToPositiveInt(Item.anilist_id)
        Candidate.MyAnimeListId = ToPositiveInt(Item.mal_id)
        Candidate.TvdbId = ToPositiveInt(Item.tvdb_id)
        Candidate.ImdbId = ToNonEmptyString(Item.imdb_id)

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) {
            Store.QueueSecondary(Candidate)
            continue
        }

        Store.Merge(Candidate, {
            MatchKeys: CORE_MATCH_KEYS,
            CreateIfMissing: false
        })
    }
}

/**
 * Adds numeric BangumiId and fills missing AniList, MAL, AniDB, and TMDB IDs
 * on existing entries from bangumi-data (no links or streaming IDs).
 */
export function ProcessBangumiDataMappings(Store, BangumiData) {
    const Items = Array.isArray(BangumiData?.items) ? BangumiData.items : null
    if (!Items) return

    for (const Item of Items) {
        if (!Item || !Array.isArray(Item.sites)) continue
        const Candidate = CreateEmptyRecord()
        for (const SiteEntry of Item.sites) {
            if (!SiteEntry || !SiteEntry.site) continue
            if (SiteEntry.site === 'bangumi') {
                Candidate.BangumiId = ToPositiveInt(SiteEntry.id)
            } else if (SiteEntry.site === 'aniList') {
                Candidate.AniListId = ToPositiveInt(SiteEntry.id)
            } else if (SiteEntry.site === 'mal') {
                Candidate.MyAnimeListId = ToPositiveInt(SiteEntry.id)
            } else if (SiteEntry.site === 'anidb') {
                Candidate.AniDbId = ToPositiveInt(SiteEntry.id)
            } else if (SiteEntry.site === 'tmdb' && typeof SiteEntry.id === 'string') {
                const Match = SiteEntry.id.match(/^(tv|movie)\/(\d+)$/)
                if (Match) {
                    const Num = ToPositiveInt(Match[2])
                    if (Num !== null) {
                        Candidate.TmdbId = Num
                        if (Match[1] === 'tv') Candidate._Meta.TmdbShowId = Num
                        else Candidate._Meta.TmdbMovieId = Num
                    }
                }
            }
        }

        if (Candidate.AniListId === null && Candidate.MyAnimeListId === null) {
            Store.QueueSecondary(Candidate)
            continue
        }

        Store.Merge(Candidate, {
            MatchKeys: CORE_MATCH_KEYS,
            CreateIfMissing: false
        })
    }
}

// --- Existing cache loading & type API fallbacks (AniList -> MyAnimeList) ---

async function LoadExistingMappings(FilePath = MAPPINGS_PATH) {
    let Raw = null

    if (Fs.existsSync(FilePath)) {
        try {
            Raw = JSON.parse(Fs.readFileSync(FilePath, 'utf8'))
        } catch (ErrorObj) {
            console.warn(`Failed reading local cache at ${FilePath}: ${ErrorObj.message}`)
        }
    }

    if (!Array.isArray(Raw) && process.env.GITHUB_ACTIONS !== 'true') {
        try {
            console.log(`Checking existing mappings from raw URL ${RAW_MAPPINGS_URL}...`)
            const Res = await fetch(RAW_MAPPINGS_URL)
            if (Res.ok) {
                Raw = await Res.json()
            } else {
                console.log(`Raw URL returned HTTP ${Res.status}; starting fresh.`)
            }
        } catch (ErrorObj) {
            console.warn(`Failed fetching raw URL ${RAW_MAPPINGS_URL}: ${ErrorObj.message}`)
        }
    }

    if (!Array.isArray(Raw)) return { PreviousEntries: [], CachedTypeIndexes: new Map() }

    const PreviousEntries = Raw.filter(Item => Item && typeof Item === 'object' && !('LastUpdated' in Item))
    const CachedTypeIndexes = new Map(UNIQUE_ID_KEYS.map(Key => [Key, new Map()]))

    for (const Entry of PreviousEntries) {
        const NormalizedType = NormalizeType(Entry.Type)
        if (!NormalizedType) continue
        const CachedItem = {
            Type: NormalizedType,
            Al: Entry.AniListId ?? null,
            Mal: Entry.MyAnimeListId ?? null
        }
        for (const Key of UNIQUE_ID_KEYS) {
            const Val = Entry[Key]
            if (Val === null || Val === undefined) continue
            const IndexMap = CachedTypeIndexes.get(Key)
            if (!IndexMap.has(Val)) IndexMap.set(Val, [])
            IndexMap.get(Val).push(CachedItem)
        }
    }

    return { PreviousEntries, CachedTypeIndexes }
}

async function LoadExistingTracks(FilePath = TRACKS_PATH) {
    if (Fs.existsSync(FilePath)) {
        try {
            return JSON.parse(Fs.readFileSync(FilePath, 'utf8'))
        } catch {
            // Fall through if unreadable
        }
    }
    if (process.env.GITHUB_ACTIONS !== 'true') {
        try {
            const Res = await fetch(RAW_TRACKS_URL)
            if (Res.ok) return await Res.json()
        } catch {
            // Ignore if not available yet
        }
    }
    return null
}

function ApplyCachedTypes(Entries, CachedTypeIndexes) {
    let CacheHits = 0
    for (const Entry of Entries) {
        if (Entry.Type !== null) continue
        for (const Key of UNIQUE_ID_KEYS) {
            const Val = Entry[Key]
            if (Val === null || Val === undefined) continue
            const Candidates = CachedTypeIndexes.get(Key)?.get(Val)
            if (!Candidates) continue
            const Match = Candidates.find(CandItem => {
                if (Entry.AniListId !== null && CandItem.Al !== null && Entry.AniListId !== CandItem.Al) return false
                if (Entry.MyAnimeListId !== null && CandItem.Mal !== null && Entry.MyAnimeListId !== CandItem.Mal) return false
                return true
            })
            if (Match) {
                Entry.Type = Match.Type
                CacheHits++
                break
            }
        }
    }
    return CacheHits
}

function ParseRetryWaitMs(Headers, Attempt, FallbackSec = 60) {
    const RetryAfter = Headers?.get('retry-after')
    if (RetryAfter) {
        const Seconds = Number(RetryAfter)
        if (Number.isFinite(Seconds) && Seconds > 0) return (Seconds + 1) * 1_000
        const DateMs = Date.parse(RetryAfter)
        if (Number.isFinite(DateMs) && DateMs > Date.now()) return (DateMs - Date.now()) + 1_000
    }
    const Reset = Number(Headers?.get('x-ratelimit-reset'))
    if (Number.isFinite(Reset) && Reset > 0) {
        const ResetMs = Reset > 1e12 ? Reset : Reset * 1_000
        if (ResetMs > Date.now()) return Math.min((ResetMs - Date.now()) + 1_000, 120_000)
    }
    return Math.min(FallbackSec * (2 ** Attempt), 120) * 1_000
}

const ANILIST_GRAPHQL_ENDPOINTS = [
    {
        Name: 'AniList',
        Url: 'https://graphql.anilist.co',
        MaxPerMinute: 30,
        MinTimeMs: 2_000,
        MaxConcurrent: 1,
        UseAuth: true
    },
    {
        Name: 'Taizen',
        Url: 'https://taizen.moe/api/graphql',
        MaxPerMinute: 120,
        MinTimeMs: 500,
        MaxConcurrent: 2,
        UseAuth: false
    }
]

function CreateRateLimiter(MaxPerMinute, MinTimeMs, MaxConcurrent = 1) {
    const Limiter = new Bottleneck({
        reservoir: MaxPerMinute,
        reservoirRefreshAmount: MaxPerMinute,
        reservoirRefreshInterval: 60 * 1_000,
        maxConcurrent: MaxConcurrent,
        minTime: MinTimeMs
    })

    let PausePromise = null
    let PausedUntil = 0
    const Pause = Ms => {
        const SafeMs = Math.max(0, Number(Ms) || 0)
        if (SafeMs === 0) return Promise.resolve()
        const Until = Date.now() + SafeMs
        if (Until <= PausedUntil && PausePromise) return PausePromise
        PausedUntil = Until
        const Current = Delay(SafeMs).then(() => {
            if (PausePromise === Current) {
                PausePromise = null
                PausedUntil = 0
            }
        })
        PausePromise = Current
        return Current
    }

    return {
        Limiter,
        Pause,
        GetPause: () => (PausePromise && Date.now() < PausedUntil ? PausePromise : null),
        GetRemainingWaitMs: () => Math.max(0, PausedUntil - Date.now())
    }
}

function CreateAniListRateLimiter() {
    // Combined pool: AniList (30/min, 1 req/2s) + Taizen (120/min, 2 req/s) = 150 req/min
    return ANILIST_GRAPHQL_ENDPOINTS.map(Ep => ({
        ...Ep,
        ...CreateRateLimiter(Ep.MaxPerMinute, Ep.MinTimeMs, Ep.MaxConcurrent),
        InFlight: 0
    }))
}

async function ExecuteGraphQlBatchOnEndpoint(Ep, Job, MaxRetries = 5) {
    const IsMalMode = Job.Mode === 'idMal'
    const Label = IsMalMode ? 'idMal_in' : 'id_in'
    const Query = IsMalMode
        ? `query($ids: [Int]) { Page(page: 1, perPage: 50) { media(idMal_in: $ids, type: ANIME) { id idMal format } } }`
        : `query($ids: [Int]) { Page(page: 1, perPage: 50) { media(id_in: $ids, type: ANIME) { id idMal format } } }`

    Ep.InFlight++
    try {
        const Res = await Ep.Limiter.schedule(async () => {
            const ActivePause = Ep.GetPause()
            if (ActivePause) await ActivePause
            const Headers = {
                'Content-Type': 'application/json',
                Accept: 'application/json'
            }
            if (Ep.UseAuth) {
                const AnilistToken = process.env.ANILIST_TOKEN?.trim()
                if (AnilistToken && AnilistToken.length > 20) {
                    Headers.Authorization = `Bearer ${AnilistToken}`
                }
            }
            return fetch(Ep.Url, {
                method: 'POST',
                headers: Headers,
                body: JSON.stringify({ query: Query, variables: { ids: Job.Ids } }),
                signal: AbortSignal.timeout(30_000)
            })
        })

        if (Res.status === 429 || Res.status >= 500) {
            const WaitMs = ParseRetryWaitMs(Res.headers, Job.Attempts, 60)
            if (Res.status === 429) Ep.Pause(WaitMs)
            const Retryable = Job.Attempts < MaxRetries
            console.warn(`(${Ep.Name} ${Label}) Rate/server limit ${Res.status} on batch ${Job.BatchNum}/${Job.TotalBatches}. Pausing ${Ep.Name} ${Math.ceil(WaitMs / 1_000)}s${Retryable ? ' and re-queueing batch' : ''}.`)
            return { MediaList: [], Ok: false, Retry: Retryable }
        }

        if (!Res.ok) {
            const Retryable = Job.Attempts < MaxRetries
            console.warn(`(${Ep.Name} ${Label}) Batch ${Job.BatchNum}/${Job.TotalBatches} returned HTTP ${Res.status}${Retryable ? '; re-queueing' : ''}.`)
            return { MediaList: [], Ok: false, Retry: Retryable }
        }

        const Remaining = Res.headers.get('x-ratelimit-remaining')
        if (Remaining === '0') {
            const WaitMs = ParseRetryWaitMs(Res.headers, 0, 60)
            console.warn(`(${Ep.Name} ${Label}) Rate limit bucket empty. Pausing ${Ep.Name} ${Math.ceil(WaitMs / 1_000)}s...`)
            Ep.Pause(WaitMs)
        }

        const Json = await Res.json()
        if (Json?.errors && !Json?.data?.Page?.media) {
            const Retryable = Job.Attempts < MaxRetries
            if (Retryable) {
                Ep.Pause(Math.min(2 * (2 ** Job.Attempts), 30) * 1_000)
            }
            return { MediaList: [], Ok: false, Retry: Retryable }
        }

        const Ok = !Json?.errors && Array.isArray(Json?.data?.Page?.media)
        return { MediaList: Json?.data?.Page?.media || [], Ok, Retry: false }
    } catch (ErrorObj) {
        const WaitMs = Math.min(2 * (2 ** Job.Attempts), 30) * 1_000
        const Retryable = Job.Attempts < MaxRetries
        console.warn(`(${Ep.Name} ${Label}) Network error on batch ${Job.BatchNum}/${Job.TotalBatches}: ${ErrorObj.message}.${Retryable ? ' Re-queueing...' : ''}`)
        Ep.Pause(WaitMs)
        return { MediaList: [], Ok: false, Retry: Retryable }
    } finally {
        Ep.InFlight--
    }
}

/**
 * Shared live pull-queue for AniList (30/min, 1 req/2s) + Taizen (120/min, 2 req/s).
 * Each worker waits until its own endpoint is free, THEN grabs the next batch from the
 * shared queue so both run simultaneously and a paused endpoint never blocks batches.
 */
export async function FetchAniListAndTaizenPool(RawAniListIds = [], RawMalIds = [], SharedPool = null, OutMissingAlIds = null) {
    const AnilistIds = [...new Set((RawAniListIds || []).map(ToPositiveInt).filter(Id => Id !== null))]
    const MalIds = [...new Set((RawMalIds || []).map(ToPositiveInt).filter(Id => Id !== null))]
    const AnilistById = new Map()
    const AnilistByMal = new Map()

    const Pool = Array.isArray(SharedPool) ? SharedPool : CreateAniListRateLimiter()
    const BatchSize = 50
    const Queue = []
    let BatchSeq = 0

    for (let I = 0; I < AnilistIds.length; I += BatchSize) {
        Queue.push({ Mode: 'id', Ids: AnilistIds.slice(I, I + BatchSize), BatchNum: ++BatchSeq, Attempts: 0 })
    }
    for (let I = 0; I < MalIds.length; I += BatchSize) {
        Queue.push({ Mode: 'idMal', Ids: MalIds.slice(I, I + BatchSize), BatchNum: ++BatchSeq, Attempts: 0 })
    }

    const TotalBatches = Queue.length
    if (!TotalBatches) {
        return { AnilistById, AnilistByMal }
    }

    for (const Job of Queue) Job.TotalBatches = TotalBatches
    console.log(`Looking up ${AnilistIds.length} id_in + ${MalIds.length} idMal_in entries on shared AniList + Taizen live queue (${TotalBatches} batches, 50/batch)...`)

    const HandledBy = Object.fromEntries(Pool.map(Ep => [Ep.Name, 0]))
    let ActiveInFlight = 0

    const RunEndpointWorker = async Ep => {
        while (Queue.length > 0 || ActiveInFlight > 0) {
            if (Queue.length === 0) {
                await Delay(50)
                continue
            }

            // Wait out any active endpoint pause BEFORE popping a batch so the other endpoint grabs it.
            const ActivePause = Ep.GetPause()
            if (ActivePause) {
                await ActivePause
                continue
            }

            // Check reservoir / spacing slot via Bottleneck by reserving only after a job exists.
            const Job = Queue.shift()
            if (!Job) continue

            ActiveInFlight++
            try {
                const { MediaList, Ok, Retry } = await ExecuteGraphQlBatchOnEndpoint(Ep, Job)
                if (Retry) {
                    Job.Attempts++
                    Queue.unshift(Job)
                    continue
                }

                HandledBy[Ep.Name] = (HandledBy[Ep.Name] || 0) + 1
                const IsMalMode = Job.Mode === 'idMal'
                const TargetMap = IsMalMode ? AnilistByMal : AnilistById
                const FoundInBatch = new Set()

                for (const Media of MediaList) {
                    const Id = ToPositiveInt(Media?.id)
                    if (Id === null) continue
                    const IdMal = ToPositiveInt(Media?.idMal)
                    const Format = NormalizeType(Media?.format)
                    const Key = IsMalMode ? IdMal : Id
                    if (Key !== null) {
                        FoundInBatch.add(Key)
                        if (!TargetMap.has(Key)) {
                            TargetMap.set(Key, { Id, IdMal, Format })
                        }
                    }
                }

                if (!IsMalMode && Ok && OutMissingAlIds) {
                    for (const QueriedId of Job.Ids) {
                        if (!FoundInBatch.has(QueriedId)) OutMissingAlIds.add(QueriedId)
                    }
                }
            } finally {
                ActiveInFlight--
            }
        }
    }

    const WorkerPromises = []
    for (const Ep of Pool) {
        for (let WorkerIdx = 0; WorkerIdx < Ep.MaxConcurrent; WorkerIdx++) {
            WorkerPromises.push(RunEndpointWorker(Ep))
        }
    }
    await Promise.all(WorkerPromises)

    if (OutMissingAlIds) {
        for (const Id of AnilistById.keys()) OutMissingAlIds.delete(Id)
    }

    const Summary = Pool.map(Ep => `${Ep.Name}=${HandledBy[Ep.Name] || 0} batches`).join(', ')
    console.log(`(AniList + Taizen live queue) Resolved ${AnilistById.size} id_in + ${AnilistByMal.size} idMal_in entries (${Summary}).`)
    return { AnilistById, AnilistByMal }
}

export async function FetchAniListMediaByIds(AnilistIds, SharedPool, OutMissingIds = null) {
    const { AnilistById } = await FetchAniListAndTaizenPool(AnilistIds, [], SharedPool, OutMissingIds)
    return AnilistById
}

export async function FetchAniListMediaByMalIds(MalIds, SharedPool) {
    const { AnilistByMal } = await FetchAniListAndTaizenPool([], MalIds, SharedPool, null)
    return AnilistByMal
}

/**
 * Safely fills missing MyAnimeListId / AniListId from AniList+Taizen responses
 * without overwriting existing values or introducing conflicting duplicate pairs.
 */
export function BackfillCoreIdsFromMedia(Store, AnilistById, AnilistByMal) {
    const ExistingByAl = new Map()
    const ExistingByMal = new Map()
    for (const Rec of Store.Entries) {
        if (Rec.AniListId !== null) {
            if (!ExistingByAl.has(Rec.AniListId)) ExistingByAl.set(Rec.AniListId, [])
            ExistingByAl.get(Rec.AniListId).push(Rec)
        }
        if (Rec.MyAnimeListId !== null) {
            if (!ExistingByMal.has(Rec.MyAnimeListId)) ExistingByMal.set(Rec.MyAnimeListId, [])
            ExistingByMal.get(Rec.MyAnimeListId).push(Rec)
        }
    }

    let FilledMal = 0
    let FilledAl = 0

    for (const Rec of Store.Entries) {
        if (Rec.AniListId !== null && Rec.MyAnimeListId === null) {
            const FoundMal = AnilistById?.get(Rec.AniListId)?.IdMal ?? null
            if (FoundMal !== null) {
                const Owners = ExistingByMal.get(FoundMal) || []
                const HasConflict = Owners.some(Owner => Owner !== Rec && Owner.AniListId !== null && Owner.AniListId !== Rec.AniListId)
                if (!HasConflict) {
                    Rec.MyAnimeListId = FoundMal
                    if (!ExistingByMal.has(FoundMal)) ExistingByMal.set(FoundMal, [])
                    ExistingByMal.get(FoundMal).push(Rec)
                    FilledMal++
                }
            }
        } else if (Rec.MyAnimeListId !== null && Rec.AniListId === null) {
            const FoundAl = AnilistByMal?.get(Rec.MyAnimeListId)?.Id ?? null
            if (FoundAl !== null) {
                const Owners = ExistingByAl.get(FoundAl) || []
                const HasConflict = Owners.some(Owner => Owner !== Rec && Owner.MyAnimeListId !== null && Owner.MyAnimeListId !== Rec.MyAnimeListId)
                if (!HasConflict) {
                    Rec.AniListId = FoundAl
                    if (!ExistingByAl.has(FoundAl)) ExistingByAl.set(FoundAl, [])
                    ExistingByAl.get(FoundAl).push(Rec)
                    FilledAl++
                }
            }
        }
    }

    let MergedAfterBackfill = 0
    if (FilledMal > 0 || FilledAl > 0) {
        RebuildStoreIndexes(Store)
        MergedAfterBackfill = Store.Consolidate()
    }

    console.log(`Core ID backfill (AniList + Taizen): +${FilledMal} MyAnimeListId, +${FilledAl} AniListId, consolidated ${MergedAfterBackfill} newly matched rows.`)
    return { FilledMal, FilledAl, MergedAfterBackfill }
}

// --- Duplicate ID prevention (AniList/MAL hybrid, AniDB type-aware, 1-to-1 unique IDs) ---

function CountFilledFields(Rec) {
    let Score = 0
    for (const Key of Object.keys(Rec)) {
        if (Key === '_Meta') continue
        if (Rec[Key] !== null && Rec[Key] !== undefined) Score++
    }
    return Score
}

function RebuildStoreIndexes(Store) {
    Store.Indexes = new Map(UNIQUE_ID_KEYS.map(Key => [Key, new Map()]))
    for (const Rec of Store.Entries) {
        Store.IndexRecord(Rec)
    }
}

function CopyMissingFields(Target, Source) {
    for (const Field of Object.keys(Target)) {
        if (Field === '_Meta') continue
        if (Target[Field] === null && Source[Field] !== null && Source[Field] !== undefined) {
            Target[Field] = Source[Field]
        }
    }
    if (Source._Meta && Target._Meta) {
        for (const MetaKey of ['TmdbShowId', 'TmdbMovieId', 'TvdbShowId', 'TvdbMovieId', 'FribbType']) {
            if (Target._Meta[MetaKey] === null && Source._Meta[MetaKey] !== null && Source._Meta[MetaKey] !== undefined) {
                Target._Meta[MetaKey] = Source._Meta[MetaKey]
            }
        }
    }
}

/**
 * Collects all AniListId and MyAnimeListId values that appear in duplicate
 * AniListId or MyAnimeListId rows so they can be verified in one batched pass.
 */
export function CollectDuplicateCoreIds(Entries) {
    const AlCounts = new Map()
    const MalCounts = new Map()

    for (const Entry of Entries) {
        if (Entry.AniListId !== null) AlCounts.set(Entry.AniListId, (AlCounts.get(Entry.AniListId) || 0) + 1)
        if (Entry.MyAnimeListId !== null) MalCounts.set(Entry.MyAnimeListId, (MalCounts.get(Entry.MyAnimeListId) || 0) + 1)
    }

    const DupAlIds = new Set()
    const DupMalIds = new Set()

    for (const Entry of Entries) {
        const IsDupAl = Entry.AniListId !== null && AlCounts.get(Entry.AniListId) > 1
        const IsDupMal = Entry.MyAnimeListId !== null && MalCounts.get(Entry.MyAnimeListId) > 1
        if (IsDupAl || IsDupMal) {
            if (Entry.AniListId !== null) DupAlIds.add(Entry.AniListId)
            if (Entry.MyAnimeListId !== null) DupMalIds.add(Entry.MyAnimeListId)
        }
    }

    return {
        AnilistIds: [...DupAlIds],
        MalIds: [...DupMalIds]
    }
}

/**
 * Hybrid duplicate resolver for the two core priority IDs (AniListId & MyAnimeListId).
 * Keeps rows that match AniList's official id <-> idMal mapping first; falls back to
 * keeping the top (richest, earliest) row and removes extra duplicate rows.
 */
export function ResolveAniListMalDuplicates(Store, AnilistById = new Map(), AnilistByMal = new Map()) {
    const GetVerification = Rec => {
        const Al = Rec.AniListId
        const Mal = Rec.MyAnimeListId
        if (Al === null || Mal === null) return 'unknown'

        const ByAl = AnilistById.get(Al)
        const ByMal = AnilistByMal.get(Mal)

        const ConfirmedMatch = (ByAl && ByAl.IdMal === Mal) || (ByMal && ByMal.Id === Al)
        if (ConfirmedMatch) return 'match'

        const ConfirmedMismatch =
            (ByAl && ByAl.IdMal !== null && ByAl.IdMal !== Mal) ||
            (ByMal && ByMal.Id !== null && ByMal.Id !== Al)
        if (ConfirmedMismatch) return 'mismatch'

        return 'unknown'
    }

    const ScoreRow = (Rec, Idx) => {
        const Status = GetVerification(Rec)
        const StatusScore = Status === 'match' ? 10_000 : Status === 'mismatch' ? -5_000 : 0
        return { Status, StatusScore, Fields: CountFilledFields(Rec), Idx }
    }

    const Removed = new Set()
    let ResolvedGroups = 0
    let OfficialPicked = 0
    let FallbackPicked = 0

    for (const Key of ['AniListId', 'MyAnimeListId']) {
        const Groups = new Map()
        for (let I = 0; I < Store.Entries.length; I++) {
            if (Removed.has(I)) continue
            const Val = Store.Entries[I][Key]
            if (Val === null || Val === undefined) continue
            if (!Groups.has(Val)) Groups.set(Val, [])
            Groups.get(Val).push(I)
        }

        for (const Indices of Groups.values()) {
            if (Indices.length <= 1) continue
            ResolvedGroups++

            const Ranked = Indices
                .map(Idx => ({ Idx, Rec: Store.Entries[Idx], ...ScoreRow(Store.Entries[Idx], Idx) }))
                .sort((A, B) =>
                    B.StatusScore - A.StatusScore ||
                    B.Fields - A.Fields ||
                    A.Idx - B.Idx
                )

            const Winner = Ranked[0]
            if (Winner.Status === 'match') OfficialPicked++
            else FallbackPicked++

            for (let Pos = 1; Pos < Ranked.length; Pos++) {
                const Loser = Ranked[Pos]
                // Only borrow missing fields from non-mismatched duplicates so wrong pairs never pollute the keeper.
                if (Loser.Status !== 'mismatch') {
                    CopyMissingFields(Winner.Rec, Loser.Rec)
                }
                Removed.add(Loser.Idx)
            }
        }
    }

    if (Removed.size > 0) {
        Store.Entries = Store.Entries.filter((_, Idx) => !Removed.has(Idx))
        RebuildStoreIndexes(Store)
    }

    console.log(`Duplicate core ID resolution: resolved ${ResolvedGroups} AniList/MAL groups, removed ${Removed.size} duplicate rows (official match: ${OfficialPicked}, top-row fallback: ${FallbackPicked}).`)
    return { ResolvedGroups, Removed: Removed.size, OfficialPicked, FallbackPicked }
}

/**
 * Deduplicates remaining unique 1-to-1 IDs after Type lookups.
 * - Multi-season show IDs (TmdbId, TvdbId, ImdbId, TraktId, ShoboiId) are never deduplicated.
 * - AniDbId allows specials/movies/different known types and known+unknown pairs,
 *   removing only extra duplicate rows when both sides have Unknown (null) Type.
 * - All other 1-to-1 unique IDs keep the top (richest, earliest) row and remove duplicates.
 */
export function DeduplicateUniqueIds(Store) {
    const Removed = new Set()
    const RemovedByField = {}

    // 1. AniDbId (specials & movies often share the main series AniDB ID)
    const AnidbGroups = new Map()
    for (let I = 0; I < Store.Entries.length; I++) {
        const Id = Store.Entries[I].AniDbId
        if (Id === null || Id === undefined) continue
        if (!AnidbGroups.has(Id)) AnidbGroups.set(Id, [])
        AnidbGroups.get(Id).push(I)
    }

    let AnidbRemoved = 0
    for (const Indices of AnidbGroups.values()) {
        if (Indices.length <= 1) continue
        // Only deduplicate among rows whose Type is Unknown (null);
        // keep different known types, known+unknown pairs, and separate titled specials/movies.
        const UnknownRows = Indices
            .filter(Idx => Store.Entries[Idx].Type === null)
            .map(Idx => ({
                Idx,
                HasCore: (Store.Entries[Idx].AniListId !== null ? 2 : 0) + (Store.Entries[Idx].MyAnimeListId !== null ? 1 : 0),
                Fields: CountFilledFields(Store.Entries[Idx])
            }))
            .sort((A, B) => B.HasCore - A.HasCore || B.Fields - A.Fields || A.Idx - B.Idx)

        if (UnknownRows.length > 1) {
            for (let Pos = 1; Pos < UnknownRows.length; Pos++) {
                Removed.add(UnknownRows[Pos].Idx)
                AnidbRemoved++
            }
        }
    }
    if (AnidbRemoved > 0) RemovedByField.AniDbId = AnidbRemoved

    // 2. Remaining 1-to-1 unique IDs (keep top row, remove duplicate)
    const OneToOneKeys = UNIQUE_ID_KEYS.filter(
        Key => Key !== 'AniListId' && Key !== 'MyAnimeListId' && Key !== 'AniDbId'
    )

    for (const Key of OneToOneKeys) {
        const Groups = new Map()
        for (let I = 0; I < Store.Entries.length; I++) {
            if (Removed.has(I)) continue
            const Val = Store.Entries[I][Key]
            if (Val === null || Val === undefined) continue
            if (!Groups.has(Val)) Groups.set(Val, [])
            Groups.get(Val).push(I)
        }

        let FieldRemoved = 0
        for (const Indices of Groups.values()) {
            if (Indices.length <= 1) continue
            const Ranked = Indices
                .map(Idx => ({
                    Idx,
                    HasCore: (Store.Entries[Idx].AniListId !== null ? 2 : 0) + (Store.Entries[Idx].MyAnimeListId !== null ? 1 : 0),
                    Fields: CountFilledFields(Store.Entries[Idx])
                }))
                .sort((A, B) => B.HasCore - A.HasCore || B.Fields - A.Fields || A.Idx - B.Idx)

            for (let Pos = 1; Pos < Ranked.length; Pos++) {
                Removed.add(Ranked[Pos].Idx)
                FieldRemoved++
            }
        }
        if (FieldRemoved > 0) RemovedByField[Key] = FieldRemoved
    }

    if (Removed.size > 0) {
        Store.Entries = Store.Entries.filter((_, Idx) => !Removed.has(Idx))
        RebuildStoreIndexes(Store)
    }

    console.log(`Unique ID deduplication: removed ${Removed.size} duplicate rows.`, Object.keys(RemovedByField).length ? RemovedByField : '(none)')
    return { Removed: Removed.size, RemovedByField }
}

/**
 * Fixes entries inside shared AniDbId groups when animap provides a single
 * different AniDbId for that entry's AniListId (keeps genuinely shared groups intact).
 */
export function FixSharedAniDbIdsFromAnimap(Store, AnimapData) {
    if (!AnimapData?.entries?.length) return 0
    const Counts = new Map()
    for (const Rec of Store.Entries) {
        if (Rec.AniDbId !== null) Counts.set(Rec.AniDbId, (Counts.get(Rec.AniDbId) || 0) + 1)
    }

    const AnimapByAl = new Map()
    for (const AnimapItem of AnimapData.entries) {
        const AlId = ToPositiveInt(AnimapItem?.anilist_id)
        const AdbList = Array.isArray(AnimapItem?.ids?.anidb)
            ? [...new Set(AnimapItem.ids.anidb.map(ToPositiveInt).filter(Id => Id !== null))]
            : []
        if (AlId !== null && AdbList.length === 1) {
            AnimapByAl.set(AlId, AdbList[0])
        }
    }

    let Fixed = 0
    for (const Rec of Store.Entries) {
        if (Rec.AniDbId === null || (Counts.get(Rec.AniDbId) || 0) <= 1) continue
        if (Rec.AniListId === null) continue
        const ProperId = AnimapByAl.get(Rec.AniListId)
        if (ProperId && ProperId !== Rec.AniDbId) {
            Rec.AniDbId = ProperId
            Fixed++
        }
    }

    if (Fixed > 0) {
        RebuildStoreIndexes(Store)
        console.log(`Fixed ${Fixed} wrong shared AniDbId values using animap.`)
    }
    return Fixed
}

async function FetchMalSingle(MalId, MalToken, MaxRetries = 4) {
    const AuthHeaders = (MalToken.includes('.') || MalToken.length > 64)
        ? { Authorization: `Bearer ${MalToken}` }
        : { 'X-MAL-CLIENT-ID': MalToken }

    for (let Attempt = 0; Attempt <= MaxRetries; Attempt++) {
        try {
            const Res = await fetch(`https://api.myanimelist.net/v2/anime/${MalId}?fields=media_type`, {
                method: 'GET',
                headers: {
                    ...AuthHeaders,
                    Accept: 'application/json'
                },
                signal: AbortSignal.timeout(30_000)
            })

            if (Res.status === 404) return { Status: 404, Type: null }

            if (Res.status === 429 || Res.status >= 500) {
                if (Attempt < MaxRetries) {
                    const WaitMs = ParseRetryWaitMs(Res.headers, Attempt, 60)
                    console.warn(`(MAL) Rate/server limit ${Res.status} for MAL ID ${MalId}. Waiting ${Math.ceil(WaitMs / 1_000)}s...`)
                    await Delay(WaitMs)
                    continue
                }
                return { Status: Res.status, Type: null }
            }

            if (!Res.ok) {
                return { Status: Res.status, Type: null }
            }

            const Json = await Res.json()
            return { Status: 200, Type: NormalizeType(Json?.media_type) }
        } catch (Error) {
            if (Attempt < MaxRetries) {
                await Delay(Math.min(5 * (2 ** Attempt), 60) * 1_000)
                continue
            }
            console.warn(`(MAL) Network error for MAL ID ${MalId}: ${Error.message}`)
            return { Status: 0, Type: null }
        }
    }
    return { Status: 0, Type: null }
}

export async function FetchTenraiFormats(MalIds, MaxRetries = 5) {
    const UniqueIds = [...new Set((MalIds || []).map(ToPositiveInt).filter(Id => Id !== null))]
    const FormatById = new Map()
    if (!UniqueIds.length) return FormatById

    // Tenrai /v4/anime supports up to 100 comma-separated MAL IDs per request (no Server Key needed).
    // Real rate limit header: "second";q=4;w=1, "minute";q=120;w=60 -> stay safely at 2 req/s & 120 req/min.
    const BatchSize = 100
    const Batches = []
    for (let I = 0; I < UniqueIds.length; I += BatchSize) {
        Batches.push(UniqueIds.slice(I, I + BatchSize))
    }

    const { Limiter, Pause, GetPause } = CreateRateLimiter(120, 500, 2)
    console.log(`Looking up ${UniqueIds.length} missing types on Tenrai in ${Batches.length} batches (100/batch, max 2 req/s & 120 req/min)...`)

    const FetchBatch = async (Ids, BatchIndex) => {
        const Url = `https://api.tenrai.org/v4/anime?ids=${Ids.join(',')}&limit=100&unapproved=true`
        for (let Attempt = 0; Attempt <= MaxRetries; Attempt++) {
            try {
                const Res = await Limiter.schedule(async () => {
                    const ActivePause = GetPause()
                    if (ActivePause) await ActivePause
                    return fetch(Url, {
                        method: 'GET',
                        headers: {
                            Accept: 'application/json',
                            'User-Agent': 'AnimeMappingsBot/1.0 (https://github.com/SIMPLYAKIB/AnimeMappings)'
                        },
                        signal: AbortSignal.timeout(30_000)
                    })
                })

                if (Res.status === 429 || Res.status >= 500) {
                    const WaitMs = ParseRetryWaitMs(Res.headers, Attempt, 60)
                    if (Res.status === 429) Pause(WaitMs)
                    if (Attempt < MaxRetries) {
                        console.warn(`(Tenrai) Rate/server limit ${Res.status} on batch ${BatchIndex + 1}/${Batches.length}. Waiting ${Math.ceil(WaitMs / 1_000)}s...`)
                        continue
                    }
                    console.warn(`(Tenrai) Batch ${BatchIndex + 1} failed after ${MaxRetries} retries with status ${Res.status}.`)
                    return
                }

                if (!Res.ok) {
                    console.warn(`(Tenrai) Batch ${BatchIndex + 1} returned HTTP ${Res.status}.`)
                    return
                }

                const Json = await Res.json()
                const Items = Array.isArray(Json?.data) ? Json.data : []
                for (const Item of Items) {
                    const MalId = ToPositiveInt(Item?.mal_id)
                    const Type = NormalizeType(Item?.type)
                    if (MalId !== null && Type !== null && !FormatById.has(MalId)) {
                        FormatById.set(MalId, Type)
                    }
                }
                return
            } catch (Error) {
                if (Attempt < MaxRetries) {
                    const WaitMs = Math.min(2 * (2 ** Attempt), 30) * 1_000
                    console.warn(`(Tenrai) Network error on batch ${BatchIndex + 1}: ${Error.message}. Retrying...`)
                    Pause(WaitMs)
                    continue
                }
                console.warn(`(Tenrai) Batch ${BatchIndex + 1} failed: ${Error.message}`)
                return
            }
        }
    }

    await Promise.all(Batches.map((Ids, Idx) => FetchBatch(Ids, Idx)))
    console.log(`(Tenrai) Resolved ${FormatById.size} formats.`)
    return FormatById
}

async function FetchMalFormats(MalIds, MalToken, OutNotFoundIds = null, MaxRuntimeMs = 12 * 60_000) {
    const FormatById = new Map()
    if (!MalIds.length) return FormatById

    if (!MalToken) {
        console.warn('MYANIMELIST_TOKEN is not set; skipping MyAnimeList lookup and falling back to Shikimori GraphQL.')
        return FormatById
    }

    // 3 parallel requests per 1 second = 180 req/min max, with a safety cap so jobs never time out
    const ChunkSize = 3
    const IntervalMs = 1_000
    const MaxPerMinute = 180
    const HardStopAt = Date.now() + MaxRuntimeMs
    let WindowStart = Date.now()
    let WindowCount = 0

    console.log(`Looking up ${MalIds.length} missing types on MyAnimeList (3 parallel / 1s, max 180 req/min)...`)

    for (let I = 0; I < MalIds.length; I += ChunkSize) {
        if (Date.now() >= HardStopAt) {
            console.warn(`(MAL) Safety time limit reached (${Math.round(MaxRuntimeMs / 60_000)}m) with ${MalIds.length - I} IDs remaining; passing the rest to Shikimori GraphQL.`)
            break
        }

        const Elapsed = Date.now() - WindowStart
        if (WindowCount >= MaxPerMinute && Elapsed < 60_000) {
            const WaitMs = (60_000 - Elapsed) + 500
            console.log(`(MAL) 1-minute window limit reached. Pausing ${Math.ceil(WaitMs / 1_000)}s...`)
            await Delay(WaitMs)
            WindowStart = Date.now()
            WindowCount = 0
        } else if (Elapsed >= 60_000) {
            WindowStart = Date.now()
            WindowCount = 0
        }

        const Chunk = MalIds.slice(I, I + ChunkSize)
        const StartedAt = Date.now()
        const Results = await Promise.all(Chunk.map(Id => FetchMalSingle(Id, MalToken)))
        WindowCount += Chunk.length

        for (let J = 0; J < Chunk.length; J++) {
            const Res = Results[J]
            if (Res.Status === 401 || Res.Status === 403) {
                console.error(`(MAL) Authentication error (${Res.Status}). Verify your MYANIMELIST_TOKEN secret.`)
                process.exit(1)
            }
            if (Res.Status === 404 && OutNotFoundIds) {
                OutNotFoundIds.add(Chunk[J])
            }
            if (Res.Type) {
                FormatById.set(Chunk[J], Res.Type)
            }
        }

        if (I + ChunkSize < MalIds.length) {
            const Spent = Date.now() - StartedAt
            if (Spent < IntervalMs) {
                await Delay(IntervalMs - Spent)
            }
        }
    }

    console.log(`(MAL) Resolved ${FormatById.size} formats.`)
    return FormatById
}

/**
 * Clears confirmed 404/not-found AniListId or MyAnimeListId values and removes
 * any entry that no longer has either core ID.
 */
export function RemoveNotFoundCoreIds(Store, MissingAlIds = new Set(), NotFoundMalIds = new Set()) {
    let ClearedAl = 0
    let ClearedMal = 0
    let DroppedRows = 0
    const Next = []

    for (const Rec of Store.Entries) {
        if (Rec.AniListId !== null && MissingAlIds.has(Rec.AniListId)) {
            Rec.AniListId = null
            ClearedAl++
        }
        if (Rec.MyAnimeListId !== null && NotFoundMalIds.has(Rec.MyAnimeListId)) {
            Rec.MyAnimeListId = null
            ClearedMal++
        }
        if (Rec.AniListId === null && Rec.MyAnimeListId === null) {
            DroppedRows++
            continue
        }
        Next.push(Rec)
    }

    if (ClearedAl > 0 || ClearedMal > 0 || DroppedRows > 0) {
        Store.Entries = Next
        RebuildStoreIndexes(Store)
    }

    if (ClearedAl > 0 || ClearedMal > 0 || DroppedRows > 0) {
        console.log(`Removed confirmed 404/not-found IDs: ${ClearedAl} AniListId, ${ClearedMal} MyAnimeListId, ${DroppedRows} entries dropped.`)
    }
    return { ClearedAl, ClearedMal, DroppedRows }
}

export async function FetchShikimoriFormats(MalIds, MaxRetries = 5) {
    const UniqueIds = [...new Set((MalIds || []).map(ToPositiveInt).filter(Id => Id !== null))]
    const FormatById = new Map()
    if (!UniqueIds.length) return FormatById

    const BatchSize = 50
    const Batches = []
    for (let I = 0; I < UniqueIds.length; I += BatchSize) {
        Batches.push(UniqueIds.slice(I, I + BatchSize))
    }

    // Shikimori limits: max 5 req/sec and 90 req/min -> space evenly at 670ms (~1.5 req/s) across all 60s
    const { Limiter, Pause, GetPause } = CreateRateLimiter(90, 670, 2)
    console.log(`Looking up ${UniqueIds.length} missing types on Shikimori GraphQL in ${Batches.length} batches (50/batch, 1 req/670ms & 90 req/min)...`)

    const FetchBatch = async (Ids, BatchIndex) => {
        const IdsStr = Ids.join(',')
        const Query = `{ animes(ids: "${IdsStr}", limit: 50) { id malId kind } }`
        for (let Attempt = 0; Attempt <= MaxRetries; Attempt++) {
            try {
                const Res = await Limiter.schedule(async () => {
                    const ActivePause = GetPause()
                    if (ActivePause) await ActivePause
                    return fetch('https://shikimori.one/api/graphql', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Accept: 'application/json',
                            'User-Agent': 'AnimeMappingsBot/1.0 (https://github.com/SIMPLYAKIB/AnimeMappings)'
                        },
                        body: JSON.stringify({ query: Query }),
                        signal: AbortSignal.timeout(30_000)
                    })
                })

                if (Res.status === 429 || Res.status >= 500) {
                    const WaitMs = ParseRetryWaitMs(Res.headers, Attempt, 60)
                    if (Res.status === 429) Pause(WaitMs)
                    if (Attempt < MaxRetries) {
                        console.warn(`(Shikimori) Rate/server limit ${Res.status} on batch ${BatchIndex + 1}/${Batches.length}. Waiting ${Math.ceil(WaitMs / 1_000)}s...`)
                        continue
                    }
                    console.warn(`(Shikimori) Batch ${BatchIndex + 1} failed after ${MaxRetries} retries with status ${Res.status}.`)
                    return
                }

                if (!Res.ok) {
                    console.warn(`(Shikimori) Batch ${BatchIndex + 1} returned HTTP ${Res.status}.`)
                    return
                }

                const Json = await Res.json()
                const Animes = Json?.data?.animes || []
                for (const Anime of Animes) {
                    const MalId = ToPositiveInt(Anime?.malId ?? Anime?.id)
                    const Type = NormalizeType(Anime?.kind)
                    if (MalId !== null && Type !== null && !FormatById.has(MalId)) {
                        FormatById.set(MalId, Type)
                    }
                }
                return
            } catch (Error) {
                if (Attempt < MaxRetries) {
                    const WaitMs = Math.min(2 * (2 ** Attempt), 30) * 1_000
                    console.warn(`(Shikimori) Network error on batch ${BatchIndex + 1}: ${Error.message}. Retrying...`)
                    Pause(WaitMs)
                    continue
                }
                console.warn(`(Shikimori) Batch ${BatchIndex + 1} failed: ${Error.message}`)
                return
            }
        }
    }

    await Promise.all(Batches.map((Ids, Idx) => FetchBatch(Ids, Idx)))
    console.log(`(Shikimori) Resolved ${FormatById.size} formats.`)
    return FormatById
}

/**
 * Shared live pull-queue running Tenrai (100/batch, 2 req/s & 120/min),
 * Shikimori (50/batch, 1 req/670ms & 90/min), and MyAnimeList (3 req/s & 180/min)
 * simultaneously. Each worker pops the next unresolved IDs only when it is free.
 * Any ID missing from Tenrai/Shikimori is handed to MAL for final lookup & HTTP 404 verification.
 */
export async function FetchMalFormatsPool(MalIds, MalToken, OutNotFoundIds = null, MalMaxRuntimeMs = 12 * 60_000) {
    const UniqueIds = [...new Set((MalIds || []).map(ToPositiveInt).filter(Id => Id !== null))]
    const FormatById = new Map()
    if (!UniqueIds.length) return FormatById

    const HasMal = Boolean(MalToken)
    if (!HasMal) {
        console.warn('MYANIMELIST_TOKEN is not set; running Tenrai + Shikimori live queue without MyAnimeList.')
    }

    const PendingQueue = [...UniqueIds]
    const MalVerifyQueue = []
    const Retries = new Map()
    const MissedBy = new Map()
    const MAX_ID_RETRIES = 4
    let ActiveInFlight = 0

    const TakeBatch = (Queue, Size) => {
        if (!Queue.length) return []
        return Queue.splice(0, Size)
    }

    const TakeForBatchApi = (ApiName, Size) => {
        const Picked = []
        const Deferred = []
        while (Picked.length < Size && PendingQueue.length > 0) {
            const Id = PendingQueue.shift()
            if (FormatById.has(Id) || OutNotFoundIds?.has(Id)) continue
            const Missed = MissedBy.get(Id)
            if (Missed?.has(ApiName)) {
                Deferred.push(Id)
                continue
            }
            Picked.push(Id)
        }
        if (Deferred.length > 0) PendingQueue.push(...Deferred)
        return Picked
    }

    const RequeueFailed = Ids => {
        for (const Id of Ids) {
            if (FormatById.has(Id) || OutNotFoundIds?.has(Id)) continue
            const NextAttempt = (Retries.get(Id) || 0) + 1
            if (NextAttempt <= MAX_ID_RETRIES) {
                Retries.set(Id, NextAttempt)
                PendingQueue.push(Id)
            } else if (HasMal && !MalVerifyQueue.includes(Id)) {
                MalVerifyQueue.push(Id)
            }
        }
    }

    const MarkMissedByBatchApi = (ApiName, Ids) => {
        for (const Id of Ids) {
            if (FormatById.has(Id) || OutNotFoundIds?.has(Id)) continue
            if (!MissedBy.has(Id)) MissedBy.set(Id, new Set())
            const Missed = MissedBy.get(Id)
            Missed.add(ApiName)
            if (HasMal) {
                MalVerifyQueue.push(Id)
            } else {
                const OtherApi = ApiName === 'Tenrai' ? 'Shikimori' : 'Tenrai'
                if (!Missed.has(OtherApi)) PendingQueue.push(Id)
            }
        }
    }

    const Stats = { Tenrai: 0, Shikimori: 0, MAL: 0 }
    const TenraiLimiter = CreateRateLimiter(120, 500, 2)
    const ShikiLimiter = CreateRateLimiter(90, 670, 2)
    const MalHardStopAt = Date.now() + MalMaxRuntimeMs
    let MalStopped = !HasMal

    console.log(`Looking up ${UniqueIds.length} missing types on shared live queue (Tenrai 100/batch + Shikimori 50/batch${HasMal ? ' + MAL 3 req/s' : ''})...`)

    const HasPendingFor = ApiName =>
        PendingQueue.some(Id => !FormatById.has(Id) && !OutNotFoundIds?.has(Id) && !MissedBy.get(Id)?.has(ApiName))

    const RunTenraiWorker = async () => {
        while (ActiveInFlight > 0 || HasPendingFor('Tenrai')) {
            if (!HasPendingFor('Tenrai')) {
                await Delay(50)
                continue
            }
            const ActivePause = TenraiLimiter.GetPause()
            if (ActivePause) {
                await ActivePause
                continue
            }
            const Batch = TakeForBatchApi('Tenrai', 100)
            if (!Batch.length) {
                await Delay(50)
                continue
            }
            ActiveInFlight++
            try {
                const Res = await TenraiLimiter.Limiter.schedule(async () => {
                    const Paused = TenraiLimiter.GetPause()
                    if (Paused) await Paused
                    return fetch(`https://api.tenrai.org/v4/anime?ids=${Batch.join(',')}&limit=100&unapproved=true`, {
                        method: 'GET',
                        headers: {
                            Accept: 'application/json',
                            'User-Agent': 'AnimeMappingsBot/1.0 (https://github.com/SIMPLYAKIB/AnimeMappings)'
                        },
                        signal: AbortSignal.timeout(30_000)
                    })
                })

                if (Res.status === 429 || Res.status >= 500) {
                    const WaitMs = ParseRetryWaitMs(Res.headers, 0, 60)
                    if (Res.status === 429) TenraiLimiter.Pause(WaitMs)
                    console.warn(`(Tenrai) Status ${Res.status} on batch of ${Batch.length}. Pausing ${Math.ceil(WaitMs / 1_000)}s and re-queueing...`)
                    RequeueFailed(Batch)
                    continue
                }
                if (!Res.ok) {
                    console.warn(`(Tenrai) HTTP ${Res.status} on batch of ${Batch.length}; re-queueing.`)
                    RequeueFailed(Batch)
                    continue
                }

                const Json = await Res.json()
                const Items = Array.isArray(Json?.data) ? Json.data : []
                const Found = new Set()
                for (const Item of Items) {
                    const MalId = ToPositiveInt(Item?.mal_id)
                    const Type = NormalizeType(Item?.type)
                    if (MalId !== null && Type !== null) {
                        Found.add(MalId)
                        if (!FormatById.has(MalId)) {
                            FormatById.set(MalId, Type)
                            Stats.Tenrai++
                        }
                    }
                }
                MarkMissedByBatchApi('Tenrai', Batch.filter(Id => !Found.has(Id)))
            } catch (Error) {
                console.warn(`(Tenrai) Network error: ${Error.message}. Re-queueing batch...`)
                TenraiLimiter.Pause(5_000)
                RequeueFailed(Batch)
            } finally {
                ActiveInFlight--
            }
        }
    }

    const RunShikimoriWorker = async () => {
        while (ActiveInFlight > 0 || HasPendingFor('Shikimori')) {
            if (!HasPendingFor('Shikimori')) {
                await Delay(50)
                continue
            }
            const ActivePause = ShikiLimiter.GetPause()
            if (ActivePause) {
                await ActivePause
                continue
            }
            const Batch = TakeForBatchApi('Shikimori', 50)
            if (!Batch.length) {
                await Delay(50)
                continue
            }
            ActiveInFlight++
            try {
                const Query = `{ animes(ids: "${Batch.join(',')}", limit: 50) { id malId kind } }`
                const Res = await ShikiLimiter.Limiter.schedule(async () => {
                    const Paused = ShikiLimiter.GetPause()
                    if (Paused) await Paused
                    return fetch('https://shikimori.one/api/graphql', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Accept: 'application/json',
                            'User-Agent': 'AnimeMappingsBot/1.0 (https://github.com/SIMPLYAKIB/AnimeMappings)'
                        },
                        body: JSON.stringify({ query: Query }),
                        signal: AbortSignal.timeout(30_000)
                    })
                })

                if (Res.status === 429 || Res.status >= 500) {
                    const WaitMs = ParseRetryWaitMs(Res.headers, 0, 60)
                    if (Res.status === 429) ShikiLimiter.Pause(WaitMs)
                    console.warn(`(Shikimori) Status ${Res.status} on batch of ${Batch.length}. Pausing ${Math.ceil(WaitMs / 1_000)}s and re-queueing...`)
                    RequeueFailed(Batch)
                    continue
                }
                if (!Res.ok) {
                    console.warn(`(Shikimori) HTTP ${Res.status} on batch of ${Batch.length}; re-queueing.`)
                    RequeueFailed(Batch)
                    continue
                }

                const Json = await Res.json()
                const Animes = Array.isArray(Json?.data?.animes) ? Json.data.animes : []
                const Found = new Set()
                for (const Anime of Animes) {
                    const MalId = ToPositiveInt(Anime?.malId ?? Anime?.id)
                    const Type = NormalizeType(Anime?.kind)
                    if (MalId !== null && Type !== null) {
                        Found.add(MalId)
                        if (!FormatById.has(MalId)) {
                            FormatById.set(MalId, Type)
                            Stats.Shikimori++
                        }
                    }
                }
                MarkMissedByBatchApi('Shikimori', Batch.filter(Id => !Found.has(Id)))
            } catch (Error) {
                console.warn(`(Shikimori) Network error: ${Error.message}. Re-queueing batch...`)
                ShikiLimiter.Pause(5_000)
                RequeueFailed(Batch)
            } finally {
                ActiveInFlight--
            }
        }
    }

    const RunMalWorker = async () => {
        if (!HasMal) return
        let WindowStart = Date.now()
        let WindowCount = 0

        while (ActiveInFlight > 0 || MalVerifyQueue.length > 0 || PendingQueue.length > 0) {
            if (Date.now() >= MalHardStopAt) {
                MalStopped = true
                console.warn(`(MAL) Safety time limit reached (${Math.round(MalMaxRuntimeMs / 60_000)}m); leaving remaining IDs to Tenrai + Shikimori.`)
                break
            }

            // Prefer IDs already missed by Tenrai/Shikimori (for final type + HTTP 404 check), otherwise pull live from pending.
            let Chunk = TakeBatch(MalVerifyQueue, 3)
            if (Chunk.length < 3) {
                Chunk.push(...TakeBatch(PendingQueue, 3 - Chunk.length))
            }
            Chunk = Chunk.filter(Id => !FormatById.has(Id) && !OutNotFoundIds?.has(Id))
            if (!Chunk.length) {
                await Delay(50)
                continue
            }

            const Elapsed = Date.now() - WindowStart
            if (WindowCount >= 180 && Elapsed < 60_000) {
                await Delay((60_000 - Elapsed) + 500)
                WindowStart = Date.now()
                WindowCount = 0
            } else if (Elapsed >= 60_000) {
                WindowStart = Date.now()
                WindowCount = 0
            }

            ActiveInFlight++
            const StartedAt = Date.now()
            try {
                const Results = await Promise.all(Chunk.map(Id => FetchMalSingle(Id, MalToken, 2)))
                WindowCount += Chunk.length
                for (let J = 0; J < Chunk.length; J++) {
                    const Id = Chunk[J]
                    const Res = Results[J]
                    if (Res.Status === 401 || Res.Status === 403) {
                        console.error(`(MAL) Authentication error (${Res.Status}). Verify your MYANIMELIST_TOKEN secret.`)
                        process.exit(1)
                    }
                    if (Res.Status === 404 && OutNotFoundIds) {
                        OutNotFoundIds.add(Id)
                    } else if (Res.Type && !FormatById.has(Id)) {
                        FormatById.set(Id, Res.Type)
                        Stats.MAL++
                    } else if (Res.Status === 0 || Res.Status === 429 || Res.Status >= 500) {
                        RequeueFailed([Id])
                    }
                }
            } finally {
                ActiveInFlight--
            }

            const Spent = Date.now() - StartedAt
            if (Spent < 1_000 && (MalVerifyQueue.length > 0 || PendingQueue.length > 0)) {
                await Delay(1_000 - Spent)
            }
        }
    }

    await Promise.all([
        RunTenraiWorker(),
        RunTenraiWorker(),
        RunShikimoriWorker(),
        RunShikimoriWorker(),
        RunMalWorker()
    ])

    console.log(`(MAL pool live queue) Resolved ${FormatById.size} formats (Tenrai=${Stats.Tenrai}, Shikimori=${Stats.Shikimori}, MAL=${Stats.MAL}${MalStopped && HasMal ? ', MAL capped' : ''}).`)
    return FormatById
}

// --- Final formatting, tracking stats, and permanent ID reconciliation ---

/**
 * Normalizes field order, strips internal _Meta, omits seasons for movies,
 * sorts entries deterministically, and assigns temporary sequential IDs.
 */
export function FinalizeEntries(RawEntries) {
    const Cleaned = RawEntries.map(Entry => {
        const Type = Entry.Type ?? null
        const IsMovie = Type === 'Movie'

        const TmdbId = IsMovie
            ? (Entry._Meta.TmdbMovieId ?? Entry.TmdbId ?? Entry._Meta.TmdbShowId ?? null)
            : (Entry._Meta.TmdbShowId ?? Entry.TmdbId ?? Entry._Meta.TmdbMovieId ?? null)

        const TvdbId = IsMovie
            ? (Entry._Meta.TvdbMovieId ?? Entry.TvdbId ?? Entry._Meta.TvdbShowId ?? null)
            : (Entry._Meta.TvdbShowId ?? Entry.TvdbId ?? Entry._Meta.TvdbMovieId ?? null)

        const Out = {
            Id: 0,
            AniListId: Entry.AniListId,
            MyAnimeListId: Entry.MyAnimeListId,
            ShikimoriId: Entry.MyAnimeListId ?? null,
            AniDbId: Entry.AniDbId,
            KitsuId: Entry.KitsuId,
            TmdbId,
            TvdbId,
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
            Type
        }

        if (!IsMovie) {
            Out.TvdbSeason = Array.isArray(Entry.TvdbSeason) && Entry.TvdbSeason.length > 0
                ? MergeAdjacentSeasonSegments(Entry.TvdbSeason)
                : null
            Out.TmdbSeason = Array.isArray(Entry.TmdbSeason) && Entry.TmdbSeason.length > 0
                ? MergeAdjacentSeasonSegments(Entry.TmdbSeason)
                : null
        }

        return Out
    })

    const NumCmp = (A, B) => {
        const Av = A ?? Infinity
        const Bv = B ?? Infinity
        return Av - Bv
    }

    Cleaned.sort((A, B) =>
        NumCmp(A.AniListId, B.AniListId) ||
        NumCmp(A.MyAnimeListId, B.MyAnimeListId) ||
        NumCmp(A.AniDbId, B.AniDbId) ||
        NumCmp(A.KitsuId, B.KitsuId) ||
        NumCmp(A.TmdbId, B.TmdbId) ||
        NumCmp(A.TvdbId, B.TvdbId) ||
        NumCmp(A.SimklId, B.SimklId) ||
        NumCmp(A.AniSearchId, B.AniSearchId) ||
        NumCmp(A.LiveChartId, B.LiveChartId) ||
        NumCmp(A.AnimeNewsNetworkId, B.AnimeNewsNetworkId) ||
        NumCmp(A.AnimeCountdownId, B.AnimeCountdownId) ||
        NumCmp(A.AnnictId, B.AnnictId) ||
        NumCmp(A.TraktId, B.TraktId) ||
        NumCmp(A.ShoboiId, B.ShoboiId) ||
        NumCmp(A.KaizeId, B.KaizeId) ||
        NumCmp(A.NautiljonId, B.NautiljonId) ||
        NumCmp(A.SilverYashaId, B.SilverYashaId) ||
        NumCmp(A.OtakotakuId, B.OtakotakuId) ||
        NumCmp(A.LetterboxdId, B.LetterboxdId) ||
        NumCmp(A.BangumiId, B.BangumiId) ||
        (A.AnimePlanetId ?? '').localeCompare(B.AnimePlanetId ?? '') ||
        (A.NotifyId ?? '').localeCompare(B.NotifyId ?? '') ||
        (A.HikkaId ?? '').localeCompare(B.HikkaId ?? '') ||
        (A.ImdbId ?? '').localeCompare(B.ImdbId ?? '')
    )

    for (let I = 0; I < Cleaned.length; I++) {
        Cleaned[I].Id = I + 1
    }

    return Cleaned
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

export function CompressIdRanges(Ids) {
    if (!Ids || Ids.length === 0) return null
    const Sorted = [...new Set(Ids)].sort((A, B) => A - B)
    const Parts = []
    let Start = Sorted[0]
    let End = Sorted[0]

    for (let I = 1; I < Sorted.length; I++) {
        if (Sorted[I] === End + 1) {
            End = Sorted[I]
        } else {
            Parts.push(Start === End ? String(Start) : `${Start}-${End}`)
            Start = Sorted[I]
            End = Sorted[I]
        }
    }
    Parts.push(Start === End ? String(Start) : `${Start}-${End}`)
    return Parts.join(', ')
}

/**
 * Builds the Entry, MissingEntry, and MissingsId report saved to data/tracks.json.
 */
export function BuildTracksStats(Entries) {
    const EntryCounts = {
        Total: Entries.length
    }
    const MissingCounts = {}
    const MissingIdLists = {}

    for (const Field of TRACK_ID_FIELDS) {
        EntryCounts[Field] = 0
        MissingCounts[Field] = 0
        MissingIdLists[Field] = []
    }

    EntryCounts.TvdbSeason = 0
    EntryCounts.TmdbSeason = 0
    EntryCounts.Type = {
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

    MissingCounts.Type = 0
    MissingCounts.TvdbSeason = 0
    MissingCounts.TmdbSeason = 0

    MissingIdLists.Type = []
    MissingIdLists.TvdbSeason = []
    MissingIdLists.TmdbSeason = []

    for (const Entry of Entries) {
        for (const Field of TRACK_ID_FIELDS) {
            if (Entry[Field] !== null && Entry[Field] !== undefined) {
                EntryCounts[Field]++
            } else {
                MissingCounts[Field]++
                MissingIdLists[Field].push(Entry.Id)
            }
        }

        const TypeKey = Entry.Type && Object.prototype.hasOwnProperty.call(EntryCounts.Type, Entry.Type)
            ? Entry.Type
            : 'Unknown'
        EntryCounts.Type[TypeKey]++

        if (TypeKey === 'Unknown') {
            MissingCounts.Type++
            MissingIdLists.Type.push(Entry.Id)
        }

        if (Entry.Type !== 'Movie') {
            if (Entry.TvdbSeason !== null && Entry.TvdbSeason !== undefined) {
                EntryCounts.TvdbSeason++
            } else {
                MissingCounts.TvdbSeason++
                MissingIdLists.TvdbSeason.push(Entry.Id)
            }

            if (Entry.TmdbSeason !== null && Entry.TmdbSeason !== undefined) {
                EntryCounts.TmdbSeason++
            } else {
                MissingCounts.TmdbSeason++
                MissingIdLists.TmdbSeason.push(Entry.Id)
            }
        }
    }

    const MissingsId = {}
    for (const [Key, Ids] of Object.entries(MissingIdLists)) {
        MissingsId[Key] = CompressIdRanges(Ids)
    }

    return {
        Entry: EntryCounts,
        MissingEntry: MissingCounts,
        MissingsId
    }
}

function SortSeasonMap(SeasonVal) {
    if (SeasonVal === null || SeasonVal === undefined) return null
    if (Array.isArray(SeasonVal)) {
        return SeasonVal.map(Seg => ({
            Season: Seg.Season ?? null,
            Start: Seg.Start ?? null,
            End: Seg.End ?? null
        }))
    }
    if (typeof SeasonVal !== 'object') return SeasonVal
    const Sorted = {}
    for (const Key of Object.keys(SeasonVal).sort((A, B) => Number(A) - Number(B))) {
        const Range = SeasonVal[Key]
        Sorted[Key] = Range && typeof Range === 'object'
            ? { Start: Range.Start ?? null, End: Range.End ?? null }
            : Range
    }
    return Sorted
}

function CanonicalizeEntryForCompare(Entry) {
    const Base = {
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
        Base.TvdbSeason = SortSeasonMap(Entry.TvdbSeason)
    }
    if ('TmdbSeason' in Entry) {
        Base.TmdbSeason = SortSeasonMap(Entry.TmdbSeason)
    }

    return Base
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
export function ReconcileWithExisting(FreshEntries, PreviousEntries) {
    if (!PreviousEntries || PreviousEntries.length === 0) {
        return {
            Entries: FreshEntries,
            Changed: FreshEntries.length > 0,
            Added: FreshEntries.length,
            Updated: 0,
            Removed: 0
        }
    }

    let MaxId = 0
    const OldExactBuckets = new Map()

    for (let I = 0; I < PreviousEntries.length; I++) {
        const OldEntry = PreviousEntries[I]
        const NumericId = Number(OldEntry.Id)
        if (Number.isInteger(NumericId) && NumericId > MaxId) MaxId = NumericId

        const Sig = JSON.stringify(CanonicalizeEntryForCompare(OldEntry))
        if (!OldExactBuckets.has(Sig)) OldExactBuckets.set(Sig, [])
        OldExactBuckets.get(Sig).push(I)
    }

    const MatchedOldIndices = new Set()
    const MatchedFreshToOld = new Map()

    // Stage 1: Exact whole-entry match first (ignoring Id).
    // Guarantees zero false diffs for unchanged entries, even when multiple entries share an ID.
    for (let FIdx = 0; FIdx < FreshEntries.length; FIdx++) {
        const FreshSig = JSON.stringify(CanonicalizeEntryForCompare(FreshEntries[FIdx]))
        const Bucket = OldExactBuckets.get(FreshSig)
        if (!Bucket) continue

        while (Bucket.length > 0) {
            const CandidateOldIdx = Bucket.shift()
            if (!MatchedOldIndices.has(CandidateOldIdx)) {
                MatchedOldIndices.add(CandidateOldIdx)
                MatchedFreshToOld.set(FIdx, { OldIdx: CandidateOldIdx, IsSame: true })
                break
            }
        }
    }

    // Stage 2: Match remaining changed entries by multi-value ID indexes (preserving permanent Id).
    const UnmatchedFreshIndices = []
    for (let FIdx = 0; FIdx < FreshEntries.length; FIdx++) {
        if (!MatchedFreshToOld.has(FIdx)) UnmatchedFreshIndices.push(FIdx)
    }

    if (UnmatchedFreshIndices.length > 0 && MatchedOldIndices.size < PreviousEntries.length) {
        const OldMultiIndexes = new Map(MATCH_WEIGHTS.map(([Key]) => [Key, new Map()]))

        for (let I = 0; I < PreviousEntries.length; I++) {
            if (MatchedOldIndices.has(I)) continue
            const OldEntry = PreviousEntries[I]
            for (const [Key] of MATCH_WEIGHTS) {
                const Val = OldEntry[Key]
                if (Val === null || Val === undefined) continue
                const IndexMap = OldMultiIndexes.get(Key)
                if (!IndexMap.has(Val)) IndexMap.set(Val, [])
                IndexMap.get(Val).push(I)
            }
        }

        const HasIdConflict = (OldEntry, NewEntry) => {
            if (NewEntry.AniListId !== null && OldEntry.AniListId != null && NewEntry.AniListId !== OldEntry.AniListId) {
                return true
            }
            if (NewEntry.MyAnimeListId !== null && OldEntry.MyAnimeListId != null && NewEntry.MyAnimeListId !== OldEntry.MyAnimeListId) {
                return true
            }
            return false
        }

        const CandidatePairs = []
        for (const FIdx of UnmatchedFreshIndices) {
            const Fresh = FreshEntries[FIdx]
            const SeenOldForFresh = new Set()

            for (const [Key] of MATCH_WEIGHTS) {
                const Val = Fresh[Key]
                if (Val === null || Val === undefined) continue
                const OldList = OldMultiIndexes.get(Key).get(Val)
                if (!OldList) continue

                for (const OldIdx of OldList) {
                    if (SeenOldForFresh.has(OldIdx)) continue
                    SeenOldForFresh.add(OldIdx)

                    const OldEntry = PreviousEntries[OldIdx]
                    if (HasIdConflict(OldEntry, Fresh)) continue

                    let Score = 0
                    for (const [WKey, Weight] of MATCH_WEIGHTS) {
                        if (Fresh[WKey] !== null && Fresh[WKey] !== undefined && Fresh[WKey] === OldEntry[WKey]) {
                            Score += Weight
                        }
                    }
                    if (Fresh.Type !== null && Fresh.Type === OldEntry.Type) {
                        Score += 5
                    }

                    if (Score > 0) {
                        CandidatePairs.push({ FIdx, OldIdx, Score, OldId: Number(OldEntry.Id) || 0 })
                    }
                }
            }
        }

        CandidatePairs.sort((A, B) =>
            B.Score - A.Score ||
            A.OldId - B.OldId ||
            A.FIdx - B.FIdx
        )

        for (const Pair of CandidatePairs) {
            if (MatchedFreshToOld.has(Pair.FIdx) || MatchedOldIndices.has(Pair.OldIdx)) continue
            MatchedFreshToOld.set(Pair.FIdx, { OldIdx: Pair.OldIdx, IsSame: false })
            MatchedOldIndices.add(Pair.OldIdx)
        }
    }

    const Reconciled = []
    let Added = 0
    let Updated = 0

    for (let FIdx = 0; FIdx < FreshEntries.length; FIdx++) {
        const Fresh = FreshEntries[FIdx]
        const Match = MatchedFreshToOld.get(FIdx)

        if (Match) {
            const OldEntry = PreviousEntries[Match.OldIdx]
            if (Match.IsSame) {
                Reconciled.push(OldEntry)
            } else {
                // Replace the entire entry with fresh data while keeping only its permanent Id
                Reconciled.push({ ...Fresh, Id: OldEntry.Id })
                Updated++
            }
        } else {
            Reconciled.push({ ...Fresh, Id: ++MaxId })
            Added++
        }
    }

    const Removed = PreviousEntries.length - MatchedOldIndices.size
    Reconciled.sort((A, B) => A.Id - B.Id)

    return {
        Entries: Reconciled,
        Changed: Added > 0 || Updated > 0 || Removed > 0,
        Added,
        Updated,
        Removed
    }
}

async function FetchSourceJson(Name, Url) {
    console.log(`Downloading ${Name} from ${Url}...`)
    const Res = await fetch(Url)
    if (!Res.ok) {
        throw new Error(`Failed downloading ${Name}: HTTP ${Res.status}`)
    }
    return await Res.json()
}

// --- Main workflow runner ---

export async function RunMappingsWorker() {
    Fs.mkdirSync(DATA_DIR, { recursive: true })

    const [{ PreviousEntries, CachedTypeIndexes }, PreviousTracks] = await Promise.all([
        LoadExistingMappings(MAPPINGS_PATH),
        LoadExistingTracks(TRACKS_PATH)
    ])
    console.log(`Loaded ${PreviousEntries.length} existing entries for cache & comparison.`)

    const [AnibridgeData, FribbData, AnimeApiData, ArmData, KometaData, BangumiData, AnimapData, XmlText, OngoingSubData] = await Promise.all([
        FetchSourceJson('AniBridge (episodes only)', SOURCES.Anibridge).catch(Err => {
            console.warn(`AniBridge unavailable (${Err.message}); falling back to animap/XML/Fribb season order.`)
            return null
        }),
        FetchSourceJson('Fribb anime-lists', SOURCES.Fribb),
        FetchSourceJson('AnimeAPI', SOURCES.AnimeApi),
        FetchSourceJson('ARM', SOURCES.Arm),
        FetchSourceJson('Kometa Anime-IDs', SOURCES.Kometa).catch(Err => {
            console.warn(`Kometa Anime-IDs unavailable (${Err.message}); skipping Kometa backfill.`)
            return null
        }),
        FetchSourceJson('bangumi-data', SOURCES.BangumiData).catch(Err => {
            console.warn(`bangumi-data unavailable (${Err.message}); skipping Bangumi backfill.`)
            return null
        }),
        FetchSourceJson('animap', SOURCES.Animap).catch(Err => {
            console.warn(`animap unavailable (${Err.message}); falling back to XML/Fribb/AniBridge season order.`)
            return null
        }),
        fetch(SOURCES.AnimeListsXml)
            .then(Res => (Res.ok ? Res.text() : null))
            .catch(Err => {
                console.warn(`Anime-Lists XML unavailable (${Err.message}); falling back to Fribb/AniBridge season order.`)
                return null
            }),
        FetchSourceJson('AnimeSchedules ongoing sub', SOURCES.OngoingSub).catch(Err => {
            console.warn(`AnimeSchedules sub.json unavailable (${Err.message}); skipping ongoing sub check.`)
            return null
        })
    ])

    const Store = new MappingStore()

    console.log('Step 1: Processing Fribb anime-lists (base)...')
    ProcessFribbMappings(Store, FribbData)
    console.log(`Entries after Fribb: ${Store.Entries.length}`)

    console.log('Step 2: Merging AnimeAPI...')
    ProcessAnimeApiMappings(Store, AnimeApiData)
    console.log(`Entries after AnimeAPI: ${Store.Entries.length}`)

    console.log('Step 3: Merging ARM (AniList & MAL IDs only)...')
    ProcessArmMappings(Store, ArmData)
    console.log(`Entries after ARM: ${Store.Entries.length}`)

    console.log('Step 4: Merging Kometa Anime-IDs (filling missing existing IDs only)...')
    ProcessKometaMappings(Store, KometaData)

    console.log('Step 5: Merging bangumi-data (BangumiId & missing existing IDs only)...')
    ProcessBangumiDataMappings(Store, BangumiData)

    const MergedExtras = Store.Consolidate()
    console.log(`Consolidated ${MergedExtras} conflict-free duplicate rows across AniListId & MyAnimeListId. Total entries: ${Store.Entries.length}`)
    Store.EnrichBySecondaryIds()

    const CacheHits = ApplyCachedTypes(Store.Entries, CachedTypeIndexes)
    console.log(`Applied cached formats from mappings.json: ${CacheHits} entries skipped API lookup.`)

    // Unified batch lookup across AniList (30/min, 1/s) + Taizen (120/min, 2/s) = 150 req/min.
    // Always requests { id idMal format } in packed 50-anime batches covering missing Type,
    // missing AniListId / MyAnimeListId, and duplicate AniListId / MyAnimeListId checks together.
    const DupCoreIds = CollectDuplicateCoreIds(Store.Entries)
    const AlIdsToFetch = new Set(DupCoreIds.AnilistIds)
    const MalIdsToFetch = new Set(DupCoreIds.MalIds)

    for (const Item of Store.Entries) {
        if (Item.AniListId !== null && (Item.Type === null || Item.MyAnimeListId === null)) {
            AlIdsToFetch.add(Item.AniListId)
        }
        if (Item.MyAnimeListId !== null && (Item.AniListId === null || (Item.Type === null && Item.AniListId === null))) {
            MalIdsToFetch.add(Item.MyAnimeListId)
        }
    }

    const AllAniListIdsToFetch = [...AlIdsToFetch]
    const AllMalIdsToFetch = [...MalIdsToFetch]
    const MissingAlIds = new Set()
    const NotFoundMalIds = new Set()

    const SharedPool = CreateAniListRateLimiter()
    const { AnilistById, AnilistByMal } = await FetchAniListAndTaizenPool(
        AllAniListIdsToFetch,
        AllMalIdsToFetch,
        SharedPool,
        MissingAlIds
    )

    if (AllAniListIdsToFetch.length === 0 && AllMalIdsToFetch.length === 0) {
        console.log('No AniList + Taizen ID or format lookups needed.')
    }

    for (const Entry of Store.Entries) {
        if (Entry.Type === null && Entry.AniListId !== null) {
            const Found = AnilistById.get(Entry.AniListId)?.Format
            if (Found) Entry.Type = Found
        }
        if (Entry.Type === null && Entry.MyAnimeListId !== null) {
            const Found = AnilistByMal.get(Entry.MyAnimeListId)?.Format
            if (Found) Entry.Type = Found
        }
    }

    ResolveAniListMalDuplicates(Store, AnilistById, AnilistByMal)
    BackfillCoreIdsFromMedia(Store, AnilistById, AnilistByMal)
    if (MissingAlIds.size > 0) {
        RemoveNotFoundCoreIds(Store, MissingAlIds, NotFoundMalIds)
    }

    // Report silent AniListId <-> MyAnimeListId mismatches caught during the same AniList+Taizen pass (#19B)
    let SilentMismatches = 0
    for (const Rec of Store.Entries) {
        if (Rec.AniListId === null || Rec.MyAnimeListId === null) continue
        const OfficialMal = AnilistById.get(Rec.AniListId)?.IdMal ?? null
        if (OfficialMal !== null && OfficialMal !== Rec.MyAnimeListId) {
            SilentMismatches++
        }
    }
    if (SilentMismatches > 0) {
        console.warn(`Detected ${SilentMismatches} silent AniListId <-> MyAnimeListId mismatches against AniList+Taizen.`)
    }

    const MalPoolNeeded = [...new Set(
        Store.Entries
            .filter(Item => Item.Type === null && Item.MyAnimeListId !== null)
            .map(Item => Item.MyAnimeListId)
    )]

    if (MalPoolNeeded.length > 0) {
        const MalToken = process.env.MYANIMELIST_TOKEN?.trim()
        const MalPoolFormats = await FetchMalFormatsPool(MalPoolNeeded, MalToken, NotFoundMalIds)
        for (const Entry of Store.Entries) {
            if (Entry.Type === null && Entry.MyAnimeListId !== null) {
                const Found = MalPoolFormats.get(Entry.MyAnimeListId)
                if (Found) Entry.Type = Found
            }
        }
        if (NotFoundMalIds.size > 0) {
            RemoveNotFoundCoreIds(Store, new Set(), NotFoundMalIds)
        }
    } else {
        console.log('No Tenrai + Shikimori + MyAnimeList format lookups needed.')
    }

    // Last-resort Type fallback from Fribb only when cache + AniList+Taizen + MAL + Shikimori had nothing (#17A)
    let FribbTypeFallbackCount = 0
    for (const Entry of Store.Entries) {
        if (Entry.Type === null && Entry._Meta?.FribbType) {
            Entry.Type = Entry._Meta.FribbType
            FribbTypeFallbackCount++
        }
    }
    if (FribbTypeFallbackCount > 0) {
        console.log(`Applied Fribb fallback Type for ${FribbTypeFallbackCount} unresolved entries.`)
    }

    // Deduplicate remaining unique 1-to-1 IDs after Type lookups finish.
    // AniDbId keeps different known types and known+unknown pairs; show-level IDs are untouched.
    DeduplicateUniqueIds(Store)
    FixSharedAniDbIdsFromAnimap(Store, AnimapData)

    console.log('Step 6: Applying ordered TvdbSeason / TmdbSeason segments (animap -> XML -> Fribb -> AniBridge)...')
    ApplyOrderedSeasonSegments(Store.Entries, AnimapData, XmlText, AnibridgeData)

    const FreshEntries = FinalizeEntries(Store.Entries)
    const OngoingAnilistIds = CollectOngoingAniListIds(OngoingSubData)
    ApplyOngoingOpenEnds(FreshEntries, OngoingAnilistIds)
    const { Entries: FinalEntries, Changed, Added, Updated, Removed } = ReconcileWithExisting(FreshEntries, PreviousEntries)

    const Tracks = BuildTracksStats(FinalEntries)
    const TracksChanged = !Fs.existsSync(TRACKS_PATH) ||
        JSON.stringify(Tracks) !== JSON.stringify(PreviousTracks)

    if (Changed) {
        const Output = [...FinalEntries, { LastUpdated: NowUnixSeconds() }]
        Fs.writeFileSync(MAPPINGS_PATH, JSON.stringify(Output, null, 2))
        console.log(`Saved ${FinalEntries.length} mappings to ${MAPPINGS_PATH} (+${Added} added, ${Updated} replaced, ${Removed} removed).`)
    } else {
        console.log('No changes detected in mappings. Skipping write to data/mappings.json.')
    }

    if (TracksChanged) {
        Fs.writeFileSync(TRACKS_PATH, JSON.stringify(Tracks, null, 2))
        console.log(`Saved tracking report to ${TRACKS_PATH} (Total: ${Tracks.Entry.Total}, AniList: ${Tracks.Entry.AniListId}).`)
    } else {
        console.log('No changes detected in tracks. Skipping write to data/tracks.json.')
    }

    return {
        Changed,
        TracksChanged,
        Count: FinalEntries.length,
        Added,
        Updated,
        Removed,
        Tracks
    }
}
