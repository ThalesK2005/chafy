export namespace main {
	
	export class Track {
	    id: string;
	    rowId?: number;
	    title: string;
	    artist: string;
	    album?: string;
	    thumbnail: string;
	    rawCover?: string;
	    duration: number;
	    source?: string;
	    quality?: string;
	    hires?: boolean;
	    streamUrl?: string;
	    offline?: boolean;
	
	    static createFrom(source: any = {}) {
	        return new Track(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.rowId = source["rowId"];
	        this.title = source["title"];
	        this.artist = source["artist"];
	        this.album = source["album"];
	        this.thumbnail = source["thumbnail"];
	        this.rawCover = source["rawCover"];
	        this.duration = source["duration"];
	        this.source = source["source"];
	        this.quality = source["quality"];
	        this.hires = source["hires"];
	        this.streamUrl = source["streamUrl"];
	        this.offline = source["offline"];
	    }
	}
	export class DiscoverResponse {
	    tracks: Track[];
	    generated_at: number;
	    based_on: string[];
	
	    static createFrom(source: any = {}) {
	        return new DiscoverResponse(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.tracks = this.convertValues(source["tracks"], Track);
	        this.generated_at = source["generated_at"];
	        this.based_on = source["based_on"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ImportResult {
	    id: number;
	    name: string;
	    imported: number;
	    source: string;
	
	    static createFrom(source: any = {}) {
	        return new ImportResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.imported = source["imported"];
	        this.source = source["source"];
	    }
	}
	export class JamInfo {
	    code: string;
	    name: string;
	    host: string;
	    member_count: number;
	
	    static createFrom(source: any = {}) {
	        return new JamInfo(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.code = source["code"];
	        this.name = source["name"];
	        this.host = source["host"];
	        this.member_count = source["member_count"];
	    }
	}
	export class Lyrics {
	    synced: string;
	    plain: string;
	
	    static createFrom(source: any = {}) {
	        return new Lyrics(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.synced = source["synced"];
	        this.plain = source["plain"];
	    }
	}
	export class Playlist {
	    id: number;
	    name: string;
	    source: string;
	    cover: string;
	    trackCount: number;
	
	    static createFrom(source: any = {}) {
	        return new Playlist(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.source = source["source"];
	        this.cover = source["cover"];
	        this.trackCount = source["trackCount"];
	    }
	}
	export class PlaylistDetail {
	    playlist: Playlist;
	    tracks: Track[];
	
	    static createFrom(source: any = {}) {
	        return new PlaylistDetail(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.playlist = this.convertValues(source["playlist"], Playlist);
	        this.tracks = this.convertValues(source["tracks"], Track);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class SyncAllResult {
	    synced_playlists: number;
	    added_tracks: number;
	
	    static createFrom(source: any = {}) {
	        return new SyncAllResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.synced_playlists = source["synced_playlists"];
	        this.added_tracks = source["added_tracks"];
	    }
	}
	export class SyncInfo {
	    linked: boolean;
	    source_url: string;
	    last_synced: number;
	
	    static createFrom(source: any = {}) {
	        return new SyncInfo(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.linked = source["linked"];
	        this.source_url = source["source_url"];
	        this.last_synced = source["last_synced"];
	    }
	}
	export class SyncResult {
	    added: number;
	    total: number;
	    tracks: Track[];
	
	    static createFrom(source: any = {}) {
	        return new SyncResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.added = source["added"];
	        this.total = source["total"];
	        this.tracks = this.convertValues(source["tracks"], Track);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class UISettings {
	    wallpaperFile: string;
	    useCoverAsBg: boolean;
	    dynamicColors: boolean;
	    customAccent: string;
	    bgBlur: number;
	    bgBrightness: number;
	    showMiku: boolean;
	    hideVisualizer: boolean;
	
	    static createFrom(source: any = {}) {
	        return new UISettings(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.wallpaperFile = source["wallpaperFile"];
	        this.useCoverAsBg = source["useCoverAsBg"];
	        this.dynamicColors = source["dynamicColors"];
	        this.customAccent = source["customAccent"];
	        this.bgBlur = source["bgBlur"];
	        this.bgBrightness = source["bgBrightness"];
	        this.showMiku = source["showMiku"];
	        this.hideVisualizer = source["hideVisualizer"];
	    }
	}
	export class User {
	    id: number;
	    username: string;
	    email: string;
	
	    static createFrom(source: any = {}) {
	        return new User(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.username = source["username"];
	        this.email = source["email"];
	    }
	}

}

