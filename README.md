# AnimeMappings

An automated anime ID and season mapping JSON dataset maintained by **SIMPLYAKIB**, saved to `data/mappings.json`.

## Sources

1. [SIMPLYAKIB/AnimeSchedules](https://github.com/SIMPLYAKIB/AnimeSchedules)
2. [cplieger/animap](https://github.com/cplieger/animap)
3. [Anime-Lists/anime-lists](https://github.com/Anime-Lists/anime-lists)
4. [Fribb/anime-lists](https://github.com/Fribb/anime-lists)
5. [nattadasu/animeApi](https://github.com/nattadasu/animeApi)
6. [kawaiioverflow/arm](https://github.com/kawaiioverflow/arm)
7. [anibridge/anibridge-mappings](https://github.com/anibridge/anibridge-mappings)
8. [Kometa-Team/Anime-IDs](https://github.com/Kometa-Team/Anime-IDs)
9. [bangumi-data/bangumi-data](https://github.com/bangumi-data/bangumi-data)
10. [AniList](https://anilist.co)
11. [Taizen](https://taizen.moe)
12. [Tenrai](https://api.tenrai.org)
13. [MyAnimeList](https://myanimelist.net)
14. [Shikimori](https://shikimori.one)

## What It Gives You

- `Id`, `AniListId`, `MyAnimeListId`, `ShikimoriId`, `AniDbId`, `KitsuId`, `TmdbId`, `TvdbId`, `ImdbId`, `SimklId`, `AnimePlanetId`, `AniSearchId`, `LiveChartId`, `AnimeNewsNetworkId`, `AnimeCountdownId`, `AnnictId`, `TraktId`, `ShoboiId`, `NotifyId`, `HikkaId`, `KaizeId`, `NautiljonId`, `SilverYashaId`, `OtakotakuId`, `LetterboxdId`, `BangumiId`
- `Type`
- `TvdbSeason`, `TmdbSeason`

## How to Use

```js
const Res = await fetch('https://raw.githubusercontent.com/SIMPLYAKIB/AnimeMappings/main/data/mappings.json')
const Mappings = await Res.json()

const Entries = Mappings.filter(Item => !('LastUpdated' in Item))
const Naruto = Entries.find(Item => Item.AniListId === 20)
console.log(Naruto)
```

## Examples

### 1. TV Show with Seasons (Naruto)

```json
{
  "Id": 1,
  "AniListId": 20,
  "MyAnimeListId": 20,
  "ShikimoriId": 20,
  "AniDbId": 239,
  "KitsuId": 11,
  "TmdbId": 46260,
  "TvdbId": 78857,
  "ImdbId": "tt0409591",
  "SimklId": 39508,
  "AnimePlanetId": "naruto",
  "AniSearchId": 2788,
  "LiveChartId": 3585,
  "AnimeNewsNetworkId": 1825,
  "AnimeCountdownId": 39508,
  "AnnictId": 1493,
  "TraktId": 46003,
  "ShoboiId": 210,
  "NotifyId": "Pjip5Kmmg",
  "HikkaId": "naruto-d8ec41",
  "KaizeId": 47,
  "NautiljonId": 51,
  "SilverYashaId": 1563,
  "OtakotakuId": 760,
  "LetterboxdId": null,
  "BangumiId": 3425,
  "Type": "Tv Show",
  "TvdbSeason": [
    { "Season": 1, "Start": 1, "End": 35 },
    { "Season": 2, "Start": 1, "End": 48 },
    { "Season": 3, "Start": 1, "End": 48 },
    { "Season": 4, "Start": 1, "End": 48 },
    { "Season": 5, "Start": 1, "End": 41 }
  ],
  "TmdbSeason": [
    { "Season": 1, "Start": 1, "End": 52 },
    { "Season": 2, "Start": 53, "End": 104 },
    { "Season": 3, "Start": 105, "End": 158 },
    { "Season": 4, "Start": 159, "End": 220 }
  ]
}
```

### 2. Movie (Your Name.)

```json
{
  "Id": 2,
  "AniListId": 21519,
  "MyAnimeListId": 32281,
  "ShikimoriId": 32281,
  "AniDbId": 11829,
  "KitsuId": 11614,
  "TmdbId": 372058,
  "TvdbId": null,
  "ImdbId": "tt5311514",
  "SimklId": 543146,
  "AnimePlanetId": "your-name",
  "AniSearchId": 11005,
  "LiveChartId": 1956,
  "AnimeNewsNetworkId": 18171,
  "AnimeCountdownId": 543146,
  "AnnictId": 4840,
  "TraktId": 224301,
  "ShoboiId": 4276,
  "NotifyId": "7VjCpFiiR",
  "HikkaId": "kimi-no-na-wa-945779",
  "KaizeId": 75,
  "NautiljonId": 5079,
  "SilverYashaId": 1831,
  "OtakotakuId": 192,
  "LetterboxdId": 307684,
  "BangumiId": 160209,
  "Type": "Movie"
}
```

### 3. Single-Season ONA (Overflow)

```json
{
  "Id": 3,
  "AniListId": 113417,
  "MyAnimeListId": 40746,
  "ShikimoriId": 40746,
  "AniDbId": 15274,
  "KitsuId": null,
  "TmdbId": 95897,
  "TvdbId": 373728,
  "ImdbId": "tt14962432",
  "SimklId": null,
  "AnimePlanetId": "overflow",
  "AniSearchId": 14792,
  "LiveChartId": 9681,
  "AnimeNewsNetworkId": 22921,
  "AnimeCountdownId": null,
  "AnnictId": 7157,
  "TraktId": null,
  "ShoboiId": 5512,
  "NotifyId": "k2aPSA8Zg",
  "HikkaId": "overflow-fd4028",
  "KaizeId": 1699,
  "NautiljonId": null,
  "SilverYashaId": 360,
  "OtakotakuId": null,
  "LetterboxdId": null,
  "BangumiId": 295001,
  "Type": "ONA",
  "TvdbSeason": [
    { "Season": 1, "Start": 1, "End": 8 }
  ],
  "TmdbSeason": [
    { "Season": 1, "Start": 1, "End": 8 }
  ]
}
```

## How to Make Your Own

1. Fork `SIMPLYAKIB/AnimeMappings` to your GitHub account (keep `LICENSE` and credit **SIMPLYAKIB**).
2. Create an app in [MyAnimeList API Settings](https://myanimelist.net/apiconfig) to get your Client ID.
3. In your repo go to **Settings → Secrets and variables → Actions** and add:
   - `MYANIMELIST_TOKEN` (your MyAnimeList Client ID)
   - `ANILIST_TOKEN` (optional)
4. Create a fine-grained GitHub token with **Actions: Read and write** on your fork.
5. Set up a `POST` cron job (for example on [cron-job.org](https://cron-job.org)) every 4 hours:

```text
https://api.github.com/repos/YOUR_USERNAME/YOUR_REPO/actions/workflows/update-mappings.yaml/dispatches
```

**Headers:**

| Key | Value |
| --- | --- |
| `Accept` | `application/vnd.github+json` |
| `Authorization` | `Bearer YOUR_GITHUB_TOKEN` |
| `Content-Type` | `application/json` |
| `X-GitHub-Api-Version` | `2022-11-28` |
| `User-Agent` | `cron-job-org` |

**Body:**

```json
{"ref":"main"}
```

6. Or run it locally:

```bash
pnpm install
MYANIMELIST_TOKEN=your_mal_token pnpm run update-mappings
```
