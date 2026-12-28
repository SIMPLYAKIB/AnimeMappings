import Fs from 'fs'
import { RunMappingsWorker } from './utils/mappings.js'

const Result = await RunMappingsWorker()

let Summary = `No mapping changes detected (${Result.Count} entries)`
if (Result.Changed && Result.TracksChanged) {
    Summary = `Updated data/mappings.json & data/tracks.json (Total: ${Result.Count} | AniList: ${Result.Tracks.Entry.AniListId} | +${Result.Added} added, ${Result.Updated} replaced, ${Result.Removed} removed)`
} else if (Result.Changed) {
    Summary = `Updated data/mappings.json (Total: ${Result.Count} | +${Result.Added} added, ${Result.Updated} replaced, ${Result.Removed} removed)`
} else if (Result.TracksChanged) {
    Summary = `Updated data/tracks.json (Total: ${Result.Count} | AniList: ${Result.Tracks.Entry.AniListId})`
}

Fs.writeFileSync('changes.txt', Summary)
console.log(Summary)
