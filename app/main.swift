import AppKit

let serverURL = URL(string: "http://127.0.0.1:4777/")!
let smallestTile: CGFloat = 22
/// Few sessions would make huge tiles; they stop growing here.
let largestTile: CGFloat = 40
/// A strip sizes its tiles as if it had at least this many, so a short strip does not get huge tiles.
let minimumTileCount = 8

/// The sizes of one strip. Each strip fills the height of its own screen, so a bigger screen gets bigger tiles.
struct TileMetrics {
    let size: CGFloat
    var gap: CGFloat { (size * 0.15).rounded() }
    var step: CGFloat { size + gap }
    /// The magnified tile and its reach grow with the tiles.
    var magnifiedSize: CGFloat { max(80, size * 1.6) }
    var radius: CGFloat { max(110, size * 2.75) }
    var scale: CGFloat { magnifiedSize / size }
    var magnifiedWidth: CGFloat { magnifiedSize + 4 }
    var padding: CGFloat { (scale - 1) * radius / 2 + 6 }
    /// The height of a topic's name in wide mode.
    var headerHeight: CGFloat { max(16, (size * 0.6).rounded()) }
}

let draggedScale: CGFloat = 1.25
let stripBottomMargin: CGFloat = 8

/// Wide mode lays the strip out in rows of this many tiles.
let wideColumns = 3

/// The frame of each tile in wide mode, measured down from the top of the strip, and the height they take together.
/// A tile starts a new row when its row is full or its group differs from the tile before it; a topic's header fills a row.
func gridCells(_ tiles: [(group: String, header: Bool)], columns: Int, metrics: TileMetrics) -> (cells: [NSRect], height: CGFloat) {
    var cells: [NSRect] = []
    var top: CGFloat = 0
    var rowHeight: CGFloat = 0
    var column = 0
    for (index, tile) in tiles.enumerated() {
        if index > 0 && (tile.header || column == columns || tile.group != tiles[index - 1].group) {
            top += rowHeight + metrics.gap
            column = 0
        }
        let height = tile.header ? metrics.headerHeight : metrics.size
        let width = tile.header ? CGFloat(columns) * metrics.step - metrics.gap : metrics.size
        cells.append(NSRect(x: CGFloat(column) * metrics.step, y: top, width: width, height: height))
        rowHeight = height
        column = tile.header ? columns : column + 1
    }
    return (cells, top + rowHeight)
}

enum Palette {
    static let terracotta = NSColor(srgbRed: 0.80, green: 0.33, blue: 0.17, alpha: 1)
    static let deepTerracotta = NSColor(srgbRed: 0.60, green: 0.22, blue: 0.11, alpha: 1)
    static let cream = NSColor(srgbRed: 1.0, green: 0.96, blue: 0.88, alpha: 1)
    static let tile = NSColor(srgbRed: 0.17, green: 0.15, blue: 0.12, alpha: 1)
    static let folder = NSColor(srgbRed: 0.33, green: 0.30, blue: 0.25, alpha: 1)
    static let tooltip = NSColor(srgbRed: 0.16, green: 0.16, blue: 0.17, alpha: 1)
    static let flash = NSColor(srgbRed: 0.94, green: 0.54, blue: 0.36, alpha: 1)
}

// MARK: - Logo

func point(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: x, y: y) }

/// The logo, a pixel rooster: one letter per pixel, the top row first. The site draws the same rows (site/public/rooster.js).
let roosterPixels = [
    "......RR.R....",
    ".....RRRRR....",
    ".....BBBBB....",
    "....BBBEBBYY..",
    "....BBBBBBYYY.",
    "....BBBBBW....",
    ".D..BBBBBW....",
    "DDD.BBBBBB....",
    "DDDBBBBBBBB...",
    ".DDBBBDDBBBB..",
    "..BBBBBDDBBB..",
    "...BBBBBBBB...",
    ".....O..O.....",
    "....OO.OO.....",
]

let roosterColors: [Character: NSColor] = [
    "R": NSColor(srgbRed: 0.90, green: 0.28, blue: 0.23, alpha: 1),
    "W": NSColor(srgbRed: 0.90, green: 0.28, blue: 0.23, alpha: 1),
    "B": Palette.terracotta,
    "D": Palette.deepTerracotta,
    "E": NSColor(srgbRed: 0.10, green: 0.07, blue: 0.05, alpha: 1),
    "Y": NSColor(srgbRed: 0.95, green: 0.69, blue: 0.20, alpha: 1),
    "O": NSColor(srgbRed: 0.91, green: 0.53, blue: 0.23, alpha: 1),
]

/// Draws the logo filling a square: the rooster on a cream plate, rounded unless the plate fills the square.
func drawLogo(in rect: NSRect, rounded: Bool = true) {
    NSGraphicsContext.saveGraphicsState()
    Palette.cream.setFill()
    if rounded {
        NSBezierPath(roundedRect: rect, xRadius: rect.width * 0.24, yRadius: rect.height * 0.24).fill()
    } else {
        rect.fill()
    }
    // Pixel art: hard edges, and each pixel a little larger than its cell so no hairline shows between two.
    NSGraphicsContext.current?.shouldAntialias = false
    let unit = rect.width / 18
    for (row, line) in roosterPixels.enumerated() {
        for (column, letter) in line.enumerated() {
            guard let color = roosterColors[letter] else { continue }
            color.setFill()
            NSRect(x: rect.minX + CGFloat(column + 2) * unit, y: rect.maxY - CGFloat(row + 3) * unit, width: unit + 0.5, height: unit + 0.5).fill()
        }
    }
    NSGraphicsContext.restoreGraphicsState()
}

func renderIcon(pixels: Int, to path: String) throws {
    guard let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
        hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
    else { throw CocoaError(.fileWriteUnknown) }

    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    let toPixels = NSAffineTransform()
    toPixels.scale(by: CGFloat(pixels) / 1024)
    toPixels.concat()

    // Full bleed: macOS rounds the corners itself, and puts an icon with transparent edges on a gray plate.
    drawLogo(in: NSRect(x: 0, y: 0, width: 1024, height: 1024), rounded: false)
    NSGraphicsContext.restoreGraphicsState()

    guard let png = bitmap.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
    try png.write(to: URL(fileURLWithPath: path))
}

// MARK: - Data

struct Face {
    let id: String
    let title: String
    let autoTitle: String
    let status: String
    /// The status a snoozed session would have awake; the same as status for an awake one.
    let awakeStatus: String
    let emoji: String
    let photo: String?
    /// The tile's background, which the session's Terminal tab shares so the two match at a glance. It turns pale in light mode.
    let color: NSColor?
    let folder: String
    let screenName: String?
    let waitingFor: String?
    let since: Double?
    let openedAt: Double?
    let snoozeUntil: Double?
    let snoozeRules: [String]
    let notes: String
    let notesAt: Double?
    let waiting: Int
    /// Items a teammate was asked to do: a blue dot when nothing waits on you.
    let team: Int
    /// What a session waits on while Claude is not thinking, such as "watching CI". Set by the session or by you.
    let wip: String?
    let wipAt: Double?
    /// "active" for the tab you look at in Terminal, "last" for that tab while another app is in front.
    var front: String?
    var topic: String?
    /// Every "(due …)", "back by …" and "promised by …" in the notes, soonest first.
    let deadlines: [Deadline]
    /// The deadline you set from the menu, in ms.
    let deadline: Double?
    /// A session of someone in your circles, which runs on their computer.
    let remote: Bool
    let owner: Person?
    let canTakeOver: Bool
    /// On a teammate's tile: what waits on the owner, shown as a grey count.
    let waitingOthers: Int
    /// The circles your own session is shared with.
    let share: [String]
    /// Prompts teammates suggested for your session.
    let suggestions: [Suggestion]
    /// A take-over of this session: "requested" or "ready", and the person who takes it.
    let handoffState: String?
    let handoffBy: String?
    let handoffOffered: Bool
    /// Your own take-over of a teammate's session: "waiting", "restoring", "need-repo" or "failed".
    let takeoverState: String?
    let takeoverError: String?
    /// The session's page on claude.ai while Remote Control is on; for a remote tile, only on your own machines.
    let rcUrl: String?
    /// Your session on another machine without Remote Control, such as "Remote Control is off on Jan's server."
    let rcOff: String?
    /// Roost can type /remote-control into it.
    let rcCanStart: Bool
    /// Set by a chat or a cloud session through the Roost connector: Remove drops it.
    let mcp: Bool
    /// Closed by Roost while snoozed: opening it resumes it, which Roost can refuse (a folder that requires a DPA).
    let parked: Bool
    /// The session's folder, for the "DPA required" mark.
    let cwd: String?
    /// The Claude account whose profile runs the session ("personal", or the <name> of ~/.claude-<name>), the label it
    /// shows (the default login's can be set), and whether that account has a DPA (a Team or Enterprise plan). Nil for a
    /// session of no profile, such as a browser tab.
    let account: String?
    let accountLabel: String?
    let accountDpa: Bool
    /// The account has no DPA as far as Roost can tell, but may have one: a move out of it asks like one out of a DPA.
    let accountUnclear: Bool
    /// The tile shows its account once the Mac has more than one.
    var showsAccount: Bool
    /// A Claude Code session that Roost can end and resume on another account: Continue On.
    let canContinueOn: Bool
    /// The last turn ended on the account's usage limit, and when it resets, in Claude Code's words or as a time.
    let limited: Bool
    let limitResets: String?
    /// Roost moved it here by itself within the last hour: the account it came from was at its usage limit.
    let limitMovedFrom: String?
    /// The adapter that shows the session, such as terminal, screen or codex.
    let via: String?
    /// Roost can type a prompt into it: Send… and Write Handoff Brief.
    let canSend: Bool
    /// When the session last wrote its handoff brief, and whether no turn ended well after that.
    let briefAt: Double?
    let briefCurrent: Bool

    init?(_ json: [String: Any]) {
        guard let id = json["id"] as? String, let status = json["status"] as? String else { return nil }
        self.id = id
        self.status = status
        awakeStatus = json["awakeStatus"] as? String ?? status
        title = json["title"] as? String ?? ""
        autoTitle = json["autoTitle"] as? String ?? ""
        emoji = json["emoji"] as? String ?? ""
        photo = json["photo"] as? String
        color = (json["color"] as? String).map { dark in
            let light = json["lightColor"] as? String ?? dark
            return NSColor(name: nil) { NSColor(hex: $0.isDark ? dark : light) }
        }
        folder = json["folder"] as? String ?? ""
        screenName = json["screenName"] as? String
        waitingFor = json["waitingFor"] as? String
        since = json["since"] as? Double
        openedAt = json["openedAt"] as? Double
        snoozeUntil = json["snoozeUntil"] as? Double
        snoozeRules = json["snoozeRules"] as? [String] ?? []
        notes = json["notes"] as? String ?? ""
        notesAt = json["notesAt"] as? Double
        waiting = json["waiting"] as? Int ?? 0
        team = json["team"] as? Int ?? 0
        wip = json["wip"] as? String
        wipAt = json["wipAt"] as? Double
        front = json["front"] as? String
        topic = json["topic"] as? String
        deadlines = (json["deadlines"] as? [[String: Any]] ?? []).compactMap(Deadline.init)
        deadline = json["deadline"] as? Double
        remote = json["remote"] as? Bool ?? false
        owner = (json["owner"] as? [String: Any]).flatMap(Person.init)
        canTakeOver = json["canTakeOver"] as? Bool ?? false
        waitingOthers = json["waitingOthers"] as? Int ?? 0
        share = json["share"] as? [String] ?? []
        suggestions = (json["suggestions"] as? [[String: Any]] ?? []).compactMap(Suggestion.init)
        let handoff = json["handoff"] as? [String: Any]
        handoffState = handoff?["state"] as? String
        handoffBy = handoff?["by"] as? String
        handoffOffered = handoff?["offered"] as? Bool ?? false
        let takeover = json["takeover"] as? [String: Any]
        takeoverState = takeover?["state"] as? String
        takeoverError = takeover?["error"] as? String
        rcUrl = json["rcUrl"] as? String
        rcOff = json["rcOff"] as? String
        rcCanStart = json["rcCanStart"] as? Bool ?? false
        mcp = json["mcp"] as? Bool ?? false
        parked = json["parked"] as? Bool ?? false
        cwd = json["cwd"] as? String
        let account = json["account"] as? [String: Any]
        self.account = account?["name"] as? String
        accountLabel = account?["label"] as? String ?? self.account
        accountDpa = account?["dpa"] as? Bool ?? false
        accountUnclear = account?["unclear"] as? Bool ?? false
        showsAccount = json["showsAccount"] as? Bool ?? false
        canContinueOn = json["canContinueOn"] as? Bool ?? false
        via = json["via"] as? String
        canSend = json["canSend"] as? Bool ?? false
        briefAt = json["briefAt"] as? Double
        briefCurrent = json["briefCurrent"] as? Bool ?? false
        limitMovedFrom = (json["limitMove"] as? [String: Any])?["from"] as? String
        let limit = json["limit"] as? [String: Any]
        limited = limit != nil
        limitResets = limit?["resets"] as? String ?? (limit?["resetsAt"] as? Double).map { at in
            let formatter = DateFormatter()
            formatter.dateFormat = "EEE HH:mm"
            return formatter.string(from: Date(timeIntervalSince1970: at / 1000))
        }
    }

    var dueThisWeek: [Deadline] { deadlines.filter { thisWeek().contains(Date(timeIntervalSince1970: $0.at / 1000)) } }

    var signature: String { "\(id)|\(status)|\(emoji)|\(title)|\(since ?? 0)|\(topic ?? "")|\(photo?.hashValue ?? 0)|\(color?.description ?? "")|\(notes.hashValue)|\(waiting)|\(team)|\(wip ?? "")|\(front ?? "")|\(deadline ?? 0)|\(owner?.initials ?? "")\(owner?.photo?.hashValue ?? 0)|\(waitingOthers)|\(share)|\(suggestions.count)|\(handoffState ?? "")|\(takeoverState ?? "")|\(rcUrl ?? "")|\(rcOff ?? "")|\(rcCanStart)|\(account ?? "")|\(accountLabel ?? "")|\(accountDpa)|\(accountUnclear)|\(showsAccount)|\(canContinueOn)|\(limited)|\(limitResets ?? "")|\(limitMovedFrom ?? "")|\(canSend)|\(briefAt ?? 0)|\(briefCurrent)" }

    var image: NSImage? {
        guard let base64 = photo?.split(separator: ",").last, let data = Data(base64Encoded: String(base64)) else { return nil }
        return NSImage(data: data)
    }

    var detail: String {
        let start = status == "wip" ? wipAt : since
        let status = status == "snoozed" ? statusText : [statusText, Face.duration(start).map { "for \($0)" }].compactMap { $0 }.joined(separator: " ")
        let opened = Face.duration(openedAt).map { "open \($0)" } ?? ""
        let noted = Face.duration(notesAt).map { "notes \($0) old" } ?? ""
        let repeats = Face.rulesText(snoozeRules).map { "snoozes \($0)" } ?? ""
        let teamText = team > 0 ? "waiting for team: \(team)" : ""
        let ownerText = owner.map { "\($0.name)'s session" + (waitingOthers > 0 ? ", waiting on \($0.name): \(waitingOthers)" : "") } ?? ""
        let suggested = suggestions.isEmpty ? "" : "suggestions: \(suggestions.count)"
        let handoff = handoffState.map { state in "\(handoffBy ?? "Someone") takes it over" + (state == "ready" ? "" : " once this turn ends") } ?? ""
        let accountText = showsAccount ? accountLabel.map { "account \($0)" + (accountDpa ? " (DPA)" : "") } ?? "" : ""
        let limitText = limited ? "usage limit reached" + (limitResets.map { ", resets \($0)" } ?? "") : ""
        let movedText = limitMovedFrom.map { "moved here from \($0), which is at its usage limit" } ?? ""
        let briefText = Face.duration(briefAt).map { "brief \($0) old" + (briefCurrent ? "" : ", from before the last turn") } ?? ""
        return [ownerText, status, limitText, movedText, handoff, suggested, teamText, repeats, folder, accountText, screenName ?? "", opened, noted, briefText, rcOff ?? ""]
            .filter { !$0.isEmpty }.joined(separator: " · ")
    }

    static let snoozeRuleTitles: [(rule: String, title: String, short: String)] = [
        ("week", "During the Week (Mon–Fri)", "Mon–Fri"),
        ("workday", "During Work Hours (Mon–Fri 9–18)", "Mon–Fri 9–18"),
        ("weekend", "During the Weekend", "on weekends"),
    ]

    /// "Mon–Fri, on weekends", or nil without repeating snoozes.
    static func rulesText(_ rules: [String]) -> String? {
        let parts = snoozeRuleTitles.filter { rules.contains($0.rule) }.map(\.short)
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    /// The snoozeUntil of "Until I Reopen": the last moment a JavaScript date can hold, so the snooze never ends by itself.
    static let untilReopened: Double = 8_640_000_000_000_000

    /// "until Sat 09:00", or the repeating snooze when it has no end.
    var snoozeNote: String {
        guard let snoozeUntil else { return Face.rulesText(snoozeRules) ?? "" }
        if snoozeUntil >= Face.untilReopened { return "until you open it" }
        let until = Date(timeIntervalSince1970: snoozeUntil / 1000)
        let formatter = DateFormatter()
        formatter.dateFormat = until.timeIntervalSinceNow > 6 * 86400 ? "EEE d MMM HH:mm" : "EEE HH:mm"
        return "until \(formatter.string(from: until))"
    }

    private var statusText: String {
        switch status {
        case "needs-me": return waitingFor.map { "Needs me · \($0)" } ?? "Needs me"
        case "working": return "Working"
        case "shell": return "Shell command running"
        case "wip": return wip.flatMap { $0.isEmpty ? nil : "Work in progress · \($0)" } ?? "Work in progress"
        case "snoozed":
            guard let snoozeUntil else { return "Snoozed" }
            if snoozeUntil >= Face.untilReopened { return "Snoozed until you open it" }
            let formatter = DateFormatter()
            let until = Date(timeIntervalSince1970: snoozeUntil / 1000)
            // A snooze of a week or longer also names the date.
            formatter.dateFormat = until.timeIntervalSinceNow > 6 * 86400 ? "EEE d MMM HH:mm" : "EEE HH:mm"
            return "Snoozed until \(formatter.string(from: until))"
        default: return "Quiet"
        }
    }

    private static func duration(_ start: Double?) -> String? {
        guard let start else { return nil }
        let minutes = max(0, Int((Date().timeIntervalSince1970 * 1000 - start) / 60000))
        if minutes < 1 { return "<1m" }
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 1440 { return "\(minutes / 60)h" }
        return "\(minutes / 1440)d"
    }
}

/// A member of one of your circles.
struct Person {
    let id: String
    let name: String
    let initials: String
    /// Their picture: an image data URL, or an emoji.
    let photo: String?
    /// You on another machine, as you marked it: its Remote Control sessions open in your browser.
    let mine: Bool
    /// A server, or an account under your name: its tiles offer "This Is Me on Another Machine".
    let maybeMine: Bool

    init?(_ json: [String: Any]) {
        guard let id = json["id"] as? String, let name = json["name"] as? String else { return nil }
        self.id = id
        self.name = name
        initials = json["initials"] as? String ?? String(name.prefix(1)).uppercased()
        photo = json["photo"] as? String
        mine = json["mine"] as? Bool ?? false
        maybeMine = json["maybeMine"] as? Bool ?? false
    }

    var image: NSImage? {
        guard let photo, photo.hasPrefix("data:image/"), let base64 = photo.split(separator: ",").last, let data = Data(base64Encoded: String(base64)) else { return nil }
        return NSImage(data: data)
    }

    var emoji: String? { photo.flatMap { $0.hasPrefix("data:") ? nil : $0 } }
}

/// A prompt a teammate suggested for your session; you send it or dismiss it.
struct Suggestion {
    let id: String
    let from: String
    let text: String

    init?(_ json: [String: Any]) {
        guard let id = json["id"] as? String, let text = json["text"] as? String else { return nil }
        self.id = id
        self.text = text
        from = json["from"] as? String ?? "Someone"
    }
}

struct Deadline {
    let at: Double
    let allDay: Bool
    let text: String

    init?(_ json: [String: Any]) {
        guard let at = json["at"] as? Double, let text = json["text"] as? String else { return nil }
        self.at = at
        self.text = text
        allDay = json["allDay"] as? Bool ?? false
    }

    var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

/// Monday 00:00 to the next Monday 00:00, local time.
func thisWeek(_ now: Date = Date()) -> DateInterval {
    var calendar = Calendar(identifier: .gregorian)
    calendar.firstWeekday = 2
    return calendar.dateInterval(of: .weekOfYear, for: now) ?? DateInterval(start: now, duration: 0)
}

let thisWeekTopicId = "roost-this-week"

private let dueFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "EEE d MMM"
    return formatter
}()

private let timeFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "HH:mm"
    return formatter
}()

/// "Today", "Tomorrow", or "Thu 19 Nov".
func dayName(_ date: Date) -> String {
    if Calendar.current.isDateInToday(date) { return "Today" }
    if Calendar.current.isDateInTomorrow(date) { return "Tomorrow" }
    return dueFormatter.string(from: date)
}

/// "Today 18:00", "Tomorrow 18:00" or "Fri 20 Nov 18:00", for a moment in ms.
func dueText(_ ms: Double) -> String {
    let date = Date(timeIntervalSince1970: ms / 1000)
    return "\(dayName(date)) \(timeFormatter.string(from: date))"
}

extension Double {
    var date: Date { Date(timeIntervalSince1970: self / 1000) }
}

func dueTime(_ deadline: Deadline) -> String { deadline.allDay ? "" : timeFormatter.string(from: deadline.date) }

/// The tooltip of the This week folder: each moment once, with the sessions due then under it.
/// For one session: its deadlines, up to three, grouped the same way.
func agendaText(_ faces: [Face], _ pick: (Face) -> [Deadline]) -> String {
    func when(_ deadline: Deadline) -> String { "\(dayName(deadline.date)) \(dueTime(deadline))".trimmingCharacters(in: .whitespaces) }
    func cut(_ text: String, _ limit: Int) -> String { text.count <= limit ? text : String(text.prefix(limit - 1)) + "…" }
    var rows: [(Deadline, String)]
    var more = 0
    if faces.count == 1, let face = faces.first {
        let due = pick(face)
        rows = due.prefix(3).map { ($0, cut($0.text, 50)) }
        more = max(0, due.count - 3)
    } else {
        rows = faces.compactMap { face in
            let due = pick(face)
            return due.first.map { ($0, cut(face.title, 32) + (due.count > 1 ? " (+\(due.count - 1))" : "")) }
        }
    }
    var lines: [String] = []
    var last: String?
    for (deadline, text) in rows.sorted(by: { $0.0.at < $1.0.at }) {
        let moment = when(deadline)
        if moment != last {
            lines.append(moment)
            last = moment
        }
        lines.append("   \(text)")
    }
    if more > 0 { lines.append("+\(more) more") }
    return lines.joined(separator: "\n")
}

struct Topic {
    let id: String
    let name: String
    var collapsed: Bool
    /// The circles your own topic is shared with.
    var share: [String] = []
    /// A topic of someone in your circles.
    var remote = false

    init(id: String, name: String, collapsed: Bool) {
        self.id = id
        self.name = name
        self.collapsed = collapsed
    }

    init?(_ json: [String: Any]) {
        guard let id = json["id"] as? String, let name = json["name"] as? String else { return nil }
        self.id = id
        self.name = name
        collapsed = json["collapsed"] as? Bool ?? false
        share = json["share"] as? [String] ?? []
        remote = json["remote"] as? Bool ?? false
    }

    var signature: String { "\(id)|\(name)|\(collapsed)|\(share)" }
}

/// One tile of the strip, below the rooster.
enum Entry {
    case topic(Topic, members: [Face])
    case face(Face)

    var memberOf: String? {
        if case .face(let face) = self { return face.topic }
        return nil
    }
}

/// A topic sits where its first session sits, and its sessions follow it.
func entries(faces: [Face], topics: [Topic]) -> [Entry] {
    var result: [Entry] = []
    var placed = Set<String>()
    for face in faces {
        guard let id = face.topic, let topic = topics.first(where: { $0.id == id }) else {
            result.append(.face(face))
            continue
        }
        guard placed.insert(id).inserted else { continue }
        let members = faces.filter { $0.topic == id }
        result.append(.topic(topic, members: members))
        if !topic.collapsed { result += members.map(Entry.face) }
    }
    return result
}

func topicDetail(_ members: [Face], collapsed: Bool) -> String {
    let needing = members.filter { $0.status == "needs-me" }.count
    let working = members.filter { $0.status == "working" }.count
    var parts = ["\(members.count) session\(members.count == 1 ? "" : "s")"]
    if needing > 0 { parts.append("\(needing) need\(needing == 1 ? "s" : "") you") }
    if working > 0 { parts.append("\(working) working") }
    let wip = members.filter { $0.status == "wip" }.count
    if wip > 0 { parts.append("\(wip) work in progress") }
    let team = members.reduce(0) { $0 + $1.team }
    if team > 0 { parts.append("\(team) waiting for team") }
    parts.append(collapsed ? "click to expand" : "click to collapse")
    return parts.joined(separator: " · ")
}

// MARK: - Panels

func makeOverlayPanel(frame: NSRect) -> NSPanel {
    let panel = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.level = .statusBar
    panel.collectionBehavior = [.canJoinAllSpaces, .ignoresCycle]
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    return panel
}

/// The corner radius of a macOS app icon, as a share of its side.
func tilePath(_ rect: NSRect) -> NSBezierPath {
    NSBezierPath(roundedRect: rect, xRadius: rect.width * 0.225, yRadius: rect.width * 0.225)
}

// MARK: - The strip

/// Magnifies the items under the cursor and reorders them, the way the Dock does.
///
/// The panel grows only while the cursor is on the strip, so at rest its empty area never
/// catches clicks that belong to the windows below.
final class StripView: NSView {
    private struct Item {
        let view: StripItemView
        let title: String
        let sessionId: String?
        let stripe: NSView?
        let notes: String
        let group: String
        let header: Bool
        let detail: () -> String
        /// Where the tile stood in the strip this one replaced, measured down from the top, while it moves to its place.
        var from: NSRect?
        /// New in this strip: it fades in as it slides into place.
        var appears = false

        var key: String { sessionId ?? "\(group)|\(title)" }
    }

    /// A tile of the old strip that this one no longer shows, shrinking into its topic.
    private struct Ghost {
        let view: NSView
        let from: NSRect
        let to: NSRect
    }

    var metrics = TileMetrics(size: 40)
    /// 1 for the single column; more in wide mode, which shows a grid without the zoom.
    var columns = 1
    /// The tiles before the first session: the rooster, and in wide mode the plus tile beside it.
    var leading = 1
    private var isWide: Bool { columns > 1 }
    var onReorder: (_ from: Int, _ to: Int) -> Void = { _, _ in }
    private var items: [Item] = []
    /// The tiles of the strip this one replaced, by key, with their frames measured down from the top.
    private var previous: [String: (view: NSView, frame: NSRect, group: String)] = [:]
    private var ghosts: [Ghost] = []
    private var morphStart: CFTimeInterval?
    /// The panel's frame before it grew to hold the old tiles while they move.
    private var morphRestore: NSRect?
    /// Set when the strip hides or shows its tiles: they fold into the rooster and grow out of it.
    var foldsIntoRooster = false
    private var isMorphing: Bool { morphStart != nil }
    private var tooltip: NSPanel?
    private var timer: Timer?
    private var amount: CGFloat = 0
    private var cursor: CGFloat = 0
    private var draggedIndex: Int?
    private var dropSlot = 0
    private(set) var topPadding: CGFloat = 0

    var isBusy: Bool { timer != nil }

    /// A rebuild under the cursor keeps the zoom and the label, so a click does not shrink the strip for a moment.
    /// Where each tile stands, measured down from the top. Taken before the panel resizes, which moves them.
    func snapshot() -> [String: (view: NSView, frame: NSRect, group: String)] {
        Dictionary(items.map { ($0.key, ($0.view as NSView, fromTop($0.view.frame), $0.group)) }) { first, _ in first }
    }

    func handOver(to next: StripView, tiles: [String: (view: NSView, frame: NSRect, group: String)]) {
        next.amount = amount
        next.cursor = cursor
        next.tooltip = tooltip
        tooltip = nil
        next.previous = tiles
    }

    func add(item view: StripItemView, title: String, sessionId: String? = nil, endsTopic: Bool = false, notes: String = "",
             group: String = "", header: Bool = false, detail: @escaping () -> String) {
        let stripe = endsTopic ? TopicEndView(frame: .zero) : nil
        items.append(Item(view: view, title: title, sessionId: sessionId, stripe: stripe, notes: notes, group: group, header: header,
                          detail: detail))
        addSubview(view)
        if let stripe { addSubview(stripe) }
        placeItems()
    }

    /// A rect measured down from the top of the strip, so it holds when the strip's height changes.
    private func fromTop(_ rect: NSRect) -> NSRect {
        NSRect(x: rect.minX, y: bounds.height - topPadding - rect.maxY, width: rect.width, height: rect.height)
    }

    private func toView(_ rect: NSRect) -> NSRect {
        NSRect(x: rect.minX, y: bounds.height - topPadding - rect.minY - rect.height, width: rect.width, height: rect.height)
    }

    /// After a rebuild every tile moves from where it stood to its new place. Tiles that stay slide and resize. The sessions
    /// of a topic that opens slide down out of its name and fade in; those of a topic that shuts slide up into it and fade out.
    /// Folding the strip does the same with the rooster.
    private func startMorph() {
        guard !previous.isEmpty else { return }
        let old = previous
        previous = [:]
        placeItems()
        let isTopic = { (view: NSView) in view is TopicView || view is TopicLabelView }
        // A small tile in the column of `rect`, in the row of `anchor`.
        let tucked = { (rect: NSRect, anchor: NSRect) -> NSRect in
            let side = rect.width * 0.5
            return NSRect(x: rect.midX - side / 2, y: anchor.midY - side / 2, width: side, height: side)
        }
        let topics = Dictionary(items.filter { isTopic($0.view) }.map { ($0.group, fromTop($0.view.frame)) }) { first, _ in first }
        let oldTopics = Dictionary(old.values.filter { isTopic($0.view) }.map { ($0.group, $0.frame) }) { first, _ in first }
        // The rooster is the first tile.
        let rooster = foldsIntoRooster ? items.first.map { fromTop($0.view.frame) } : nil
        let oldRooster = foldsIntoRooster ? items.first.flatMap { old[$0.key]?.frame } : nil
        var moves = false
        for index in items.indices {
            let now = fromTop(items[index].view.frame)
            if let from = old[items[index].key]?.frame {
                items[index].from = from
                if abs(from.minX - now.minX) + abs(from.minY - now.minY) + abs(from.width - now.width) > 0.5 { moves = true }
            } else {
                items[index].from = tucked(now, oldTopics[items[index].group] ?? oldRooster ?? now)
                items[index].appears = true
                moves = true
            }
        }
        let keys = Set(items.map(\.key))
        for (key, tile) in old where !keys.contains(key) {
            addSubview(tile.view, positioned: .below, relativeTo: nil)
            ghosts.append(Ghost(view: tile.view, from: tile.frame, to: tucked(tile.frame, topics[tile.group] ?? rooster ?? tile.frame)))
            moves = true
        }
        guard moves else {
            for index in items.indices { items[index].from = nil }
            return
        }
        morphStart = CACurrentMediaTime()
        begin()
        // The panel holds the old tiles until they reach their place.
        let extent = old.values.reduce(NSRect.zero) { $0.union($1.frame) }
        let (wider, taller) = (max(0, extent.maxX - bounds.width), max(0, extent.maxY - (bounds.height - topPadding)))
        if let window, wider > 0 || taller > 0 {
            let frame = window.frame
            morphRestore = frame
            window.setFrame(NSRect(x: frame.minX, y: frame.minY - taller, width: frame.width + wider, height: frame.height + taller), display: false)
        }
        placeItems()
    }

    /// Eases each tile from its old frame to the one the layout gives it now.
    private func applyMorph() {
        guard let start = morphStart else { return }
        let progress = min(1, (CACurrentMediaTime() - start) / 0.35)
        // Ease in and out, so nothing starts or stops with a jolt.
        let eased = progress < 0.5 ? 4 * pow(progress, 3) : 1 - pow(-2 * progress + 2, 3) / 2
        let blend = { (from: NSRect, to: NSRect) in
            NSRect(x: from.minX + (to.minX - from.minX) * eased, y: from.minY + (to.minY - from.minY) * eased,
                   width: from.width + (to.width - from.width) * eased, height: from.height + (to.height - from.height) * eased)
        }
        for item in items {
            guard let from = item.from else { continue }
            item.view.frame = toView(blend(from, fromTop(item.view.frame)))
            if item.appears { item.view.alphaValue = eased }
        }
        for ghost in ghosts {
            ghost.view.frame = toView(blend(ghost.from, ghost.to))
            ghost.view.alphaValue = 1 - eased
        }
        guard progress >= 1 else { return }
        morphStart = nil
        for index in items.indices {
            items[index].from = nil
            items[index].appears = false
            items[index].view.alphaValue = 1
        }
        ghosts.forEach { $0.view.removeFromSuperview() }
        ghosts = []
        if let frame = morphRestore {
            morphRestore = nil
            window?.setFrame(frame, display: false)
            placeItems()
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }

    override func mouseEntered(with event: NSEvent) { begin() }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let window else {
            timer?.invalidate()
            timer = nil
            tooltip?.close()
            return
        }
        if amount > 0 {
            // Zoomed already: grow at once, before the panel shows a frame at rest size.
            begin()
            placeItems()
        }
        startMorph()
        if amount > 0 || isMorphing { return }
        if window.frame.contains(NSEvent.mouseLocation) {
            // A rebuild under a resting cursor produces no mouseEntered.
            DispatchQueue.main.async { self.begin() }
        } else {
            // The cursor left while the strip was rebuilt: no tick runs to put away the label it handed over.
            tooltip?.orderOut(nil)
        }
    }

    private func begin() {
        guard let window, timer == nil else { return }
        if !isWide {
            topPadding = metrics.padding
            let rest = window.frame
            window.setFrame(
                NSRect(x: rest.minX, y: rest.minY - metrics.padding, width: metrics.magnifiedWidth, height: rest.height + 2 * metrics.padding),
                display: false)
        }
        let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in autoreleasepool { self?.tick() } }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    private func tick() {
        guard let window, !StripItemView.isMovingStrip else {
            tooltip?.orderOut(nil)
            return
        }
        let mouse = NSEvent.mouseLocation
        if isWide { return tickWide(convert(window.convertPoint(fromScreen: mouse), from: nil)) }
        let frame = window.frame
        let restTop = frame.maxY - topPadding
        if let dragged = draggedIndex {
            tooltip?.orderOut(nil)
            stepReorder(dragged: dragged, cursor: restTop - mouse.y)
            return
        }

        let restBottom = frame.minY + topPadding
        let inside = mouse.x >= frame.minX - 2 && mouse.x <= frame.minX + metrics.magnifiedWidth
            && mouse.y >= restBottom - 14 && mouse.y <= restTop + 14

        amount += ((inside ? 1 : 0) - amount) * 0.3
        if inside { cursor = restTop - mouse.y }
        if !inside && amount < 0.01 && !isMorphing {
            finish()
        } else {
            placeItems()
            if inside {
                showTooltip(min(max(Int((cursor - metrics.size / 2 + metrics.step / 2) / metrics.step), 0), items.count - 1))
            } else {
                tooltip?.orderOut(nil)
            }
        }
    }

    /// Wide mode has no zoom: the label follows the tile under the cursor.
    private func tickWide(_ point: NSPoint) {
        if let dragged = draggedIndex {
            tooltip?.orderOut(nil)
            return stepReorderWide(dragged: dragged, point: point)
        }
        guard bounds.insetBy(dx: -2, dy: -2).contains(point) || isMorphing else { return finish() }
        placeItems()
        let half = metrics.gap / 2
        if let index = items.firstIndex(where: { !$0.view.isHidden && $0.view.frame.insetBy(dx: -half, dy: -half).contains(point) }) {
            showTooltip(index)
        } else {
            tooltip?.orderOut(nil)
        }
    }

    private func showTooltip(_ index: Int) {
        guard let window, items.indices.contains(index) else { return }
        let item = items[index]
        let detail = item.detail()
        let size = TooltipView.size(title: item.title, detail: detail, notes: item.notes)
        let tileMid = window.frame.minY + item.view.frame.midY
        var frame = NSRect(x: window.frame.minX + (isWide ? bounds.width : item.view.frame.maxX) + 8, y: tileMid - size.height / 2, width: size.width, height: size.height)
        // Long notes make a tall label. It stays on the screen, and its arrow keeps pointing at the tile.
        if let visible = window.screen?.visibleFrame {
            frame.origin.y = max(min(frame.minY, visible.maxY - 4 - frame.height), visible.minY + 4)
        }

        let panel = tooltip ?? makeOverlayPanel(frame: frame)
        if tooltip == nil {
            panel.ignoresMouseEvents = true
            panel.contentView = TooltipView(frame: NSRect(origin: .zero, size: size))
            tooltip = panel
        }
        panel.setFrame(frame, display: false)
        (panel.contentView as? TooltipView)?.show(title: item.title, detail: detail, notes: item.notes, arrowY: tileMid - frame.minY)
        panel.orderFrontRegardless()
    }

    private func finish() {
        guard let window else { return }
        timer?.invalidate()
        timer = nil
        amount = 0
        if !isWide {
            let grown = window.frame
            window.setFrame(
                NSRect(x: grown.minX, y: grown.minY + topPadding, width: metrics.size, height: grown.height - 2 * topPadding),
                display: false)
        }
        topPadding = 0
        tooltip?.orderOut(nil)
        placeItems()
    }

    private func restCenter(_ slot: Int) -> CGFloat { metrics.size / 2 + CGFloat(slot) * metrics.step }

    private func setFrame(of view: NSView, center: CGFloat, size: CGFloat) {
        view.frame = NSRect(x: 0, y: bounds.height - topPadding - center - size / 2, width: size, height: size)
    }

    /// The grid frames of the tiles in the given order, in view coordinates.
    private func gridFrames(_ tiles: [(group: String, header: Bool)]) -> [NSRect] {
        gridCells(tiles, columns: columns, metrics: metrics).cells.map {
            NSRect(x: $0.minX, y: bounds.height - topPadding - $0.maxY, width: $0.width, height: $0.height)
        }
    }

    /// A fisheye along the strip: the point under the cursor stays still and the rest slides apart.
    private func placeItems() {
        if isWide {
            let frames = gridFrames(items.map { ($0.group, $0.header) })
            for (index, item) in items.enumerated() { item.view.frame = frames[index] }
            applyMorph()
            return placeStripes()
        }
        let strength = (metrics.scale - 1) * amount
        var filled: CGFloat = 0
        for (index, item) in items.enumerated() {
            if index > 0 { filled += metrics.gap }
            let rest = filled + metrics.size / 2
            filled += metrics.size
            let offset = cursor - rest
            let distance = abs(offset)
            let center = cursor - (offset < 0 ? -1 : 1) * stretched(distance, strength: strength)
            let wave = distance < metrics.radius ? pow(cos(.pi * distance / (2 * metrics.radius)), 2) : 0
            setFrame(of: item.view, center: center, size: metrics.size * (1 + strength * wave))
        }
        applyMorph()
        placeStripes()
    }

    /// Each stripe sits in the middle of the gap below the last session of its topic.
    private func placeStripes() {
        for (index, item) in items.enumerated() {
            guard let stripe = item.stripe else { continue }
            stripe.isHidden = isMorphing || draggedIndex != nil
            // In wide mode the next topic's name marks the end.
            if isWide { stripe.isHidden = true }
            let top = item.view.frame.minY
            let bottom = index + 1 < items.count ? items[index + 1].view.frame.maxY : top - metrics.gap
            stripe.frame = NSRect(x: 4, y: (top + bottom) / 2 - 1, width: max(item.view.frame.width - 8, 0), height: 2)
        }
    }

    /// The integral of the size curve, so items neither overlap nor drift apart.
    private func stretched(_ distance: CGFloat, strength: CGFloat) -> CGFloat {
        guard distance < metrics.radius else { return distance + strength * metrics.radius / 2 }
        return distance + strength * (distance / 2 + metrics.radius / (2 * .pi) * sin(.pi * distance / metrics.radius))
    }

    func beginReorder(_ view: StripItemView) {
        guard draggedIndex == nil, let index = items.firstIndex(where: { $0.view === view }) else { return }
        begin()
        draggedIndex = index
        dropSlot = index
        addSubview(view, positioned: .above, relativeTo: nil)
        placeStripes()
    }

    /// The dragged tile follows the cursor and the others open a gap at the drop slot.
    private func stepReorder(dragged: Int, cursor: CGFloat) {
        let first = items.firstIndex { $0.view.reorders } ?? 1
        let last = items.lastIndex { $0.view.reorders } ?? items.count - 1
        dropSlot = min(max(Int(((cursor - metrics.size / 2) / metrics.step).rounded()), first), last)
        amount = 0
        for (index, item) in items.enumerated() {
            let isDragged = index == dragged
            let order = index < dragged ? index : index - 1
            let slot = isDragged ? dropSlot : (order < dropSlot ? order : order + 1)
            let current = bounds.height - topPadding - item.view.frame.midY
            let center = isDragged
                ? min(max(cursor, restCenter(first)), restCenter(last))
                : current + (restCenter(slot) - current) * 0.3
            let target = isDragged ? metrics.size * draggedScale : metrics.size
            setFrame(of: item.view, center: center, size: item.view.frame.width + (target - item.view.frame.width) * 0.3)
        }
    }

    /// The grid version of the drag: the drop slot is the nearest tile, and the others move to their cells in the new order.
    private func stepReorderWide(dragged: Int, point: NSPoint) {
        let first = items.firstIndex { $0.view.reorders } ?? 1
        let last = items.lastIndex { $0.view.reorders } ?? items.count - 1
        let rest = gridFrames(items.map { ($0.group, $0.header) })
        let distance = { (index: Int) in hypot(rest[index].midX - point.x, rest[index].midY - point.y) }
        dropSlot = (first...last).min { distance($0) < distance($1) } ?? dragged
        var order = Array(items.indices)
        order.remove(at: dragged)
        order.insert(dragged, at: dropSlot)
        // A dragged session joins the group it lands in.
        let tiles = order.enumerated().map { position, index -> (group: String, header: Bool) in
            let item = items[index]
            return (index == dragged && position > 0 && !item.header ? items[order[position - 1]].group : item.group, item.header)
        }
        for (position, target) in gridFrames(tiles).enumerated() {
            let view = items[order[position]].view
            if order[position] == dragged {
                let size = items[dragged].header ? rest[dragged].size : NSSize(width: metrics.size * draggedScale, height: metrics.size * draggedScale)
                view.frame = NSRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height)
            } else {
                let now = view.frame
                view.frame = NSRect(x: now.minX + (target.minX - now.minX) * 0.3, y: now.minY + (target.minY - now.minY) * 0.3,
                                    width: now.width + (target.width - now.width) * 0.3, height: now.height + (target.height - now.height) * 0.3)
            }
        }
    }

    func endReorder() {
        guard let dragged = draggedIndex else { return }
        draggedIndex = nil
        onReorder(dragged - leading, dropSlot - leading)
    }
}

class StripItemView: NSView {
    static var isMovingStrip = false
    var onClick: () -> Void = {}
    var onMoved: () -> Void = {}
    var onMenu: (NSEvent, NSView) -> Void = { _, _ in }
    /// False for the copies in the This week folder: their own tile is the one to drag.
    var canReorder = true
    var reorders: Bool { canReorder }
    private var lastMouse: NSPoint?
    private var didDrag = false

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func rightMouseDown(with event: NSEvent) { onMenu(event, self) }

    override func mouseDown(with event: NSEvent) {
        lastMouse = NSEvent.mouseLocation
        didDrag = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let window, let last = lastMouse else { return }
        let now = NSEvent.mouseLocation
        let (dx, dy) = (now.x - last.x, now.y - last.y)
        if !didDrag && hypot(dx, dy) < 4 { return }
        didDrag = true
        if reorders {
            (superview as? StripView)?.beginReorder(self)
            return
        }
        StripItemView.isMovingStrip = true
        window.setFrameOrigin(NSPoint(x: window.frame.minX + dx, y: window.frame.minY + dy))
        lastMouse = now
    }

    override func mouseUp(with event: NSEvent) {
        StripItemView.isMovingStrip = false
        if !didDrag {
            onClick()
        } else if reorders {
            (superview as? StripView)?.endReorder()
        } else {
            onMoved()
        }
    }
}

final class RoosterView: StripItemView {
    override var reorders: Bool { false }

    override func draw(_ dirtyRect: NSRect) { drawLogo(in: bounds) }
}

/// The last tile. It starts a new Claude session and cannot be dragged.
final class PlusView: StripItemView {
    override var reorders: Bool { false }

    override func mouseDragged(with event: NSEvent) {}

    override func draw(_ dirtyRect: NSRect) {
        let inner = bounds.insetBy(dx: 1, dy: 1)
        Palette.tile.setFill()
        tilePath(inner).fill()
        let arm = inner.width * 0.18
        let plus = NSBezierPath()
        plus.move(to: point(inner.midX - arm, inner.midY))
        plus.line(to: point(inner.midX + arm, inner.midY))
        plus.move(to: point(inner.midX, inner.midY - arm))
        plus.line(to: point(inner.midX, inner.midY + arm))
        plus.lineWidth = max(inner.width * 0.07, 1.5)
        plus.lineCapStyle = .round
        Palette.cream.setStroke()
        plus.stroke()
    }
}

/// A small orange spinner, the same size as the notification dot.
final class SpinnerView: NSView {
    private var timer: Timer?

    // The tile below handles every click.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        timer?.invalidate()
        timer = nil
        guard window != nil else { return }
        let timer = Timer(timeInterval: 1.0 / 24, repeats: true) { [weak self] _ in autoreleasepool { self?.needsDisplay = true } }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    override func draw(_ dirtyRect: NSRect) {
        Palette.tile.setFill()
        NSBezierPath(ovalIn: bounds).fill()
        let start = CGFloat(Date().timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1)) * -360
        let arc = NSBezierPath()
        arc.appendArc(
            withCenter: NSPoint(x: bounds.midX, y: bounds.midY), radius: bounds.width * 0.3,
            startAngle: start, endAngle: start + 270)
        arc.lineWidth = bounds.width * 0.17
        arc.lineCapStyle = .round
        NSColor.systemOrange.setStroke()
        arc.stroke()
    }
}

/// A tile with a red dot when it needs the user and a spinner while it works.
/// A tile with a red dot when it needs the user, or a red badge with the number of things that wait for the user,
/// and a spinner while it works.
class TileView: StripItemView {
    private let ownStatus: String
    private let awakeStatus: String
    private let waiting: Int
    private let team: Int
    private let front: String?
    private var spinner: SpinnerView?
    /// True while the cursor is on a snoozed tile: it shows its badges like an awake one.
    var revealsSnoozed = false

    /// The status the badges show: a snoozed tile under the cursor shows the one it would have awake.
    private var status: String { ownStatus == "snoozed" && revealsSnoozed ? awakeStatus : ownStatus }
    private var showsCount: Bool { waiting > 0 && status != "snoozed" && status != "wip" }

    private var dotRect: NSRect {
        let side = bounds.width * 0.3
        return NSRect(x: bounds.maxX - side, y: bounds.maxY - side, width: side, height: side)
    }

    /// The badge has the top-right corner, so the spinner moves down.
    private var spinnerRect: NSRect { showsCount ? dotRect.offsetBy(dx: 0, dy: -(bounds.height - dotRect.height)) : dotRect }

    init(frame: NSRect, status: String, awakeStatus: String? = nil, waiting: Int, team: Int = 0, front: String? = nil) {
        ownStatus = status
        self.awakeStatus = awakeStatus ?? status
        self.waiting = waiting
        self.team = team
        self.front = front
        super.init(frame: frame)
        if status == "working" {
            let spinner = SpinnerView(frame: spinnerRect)
            addSubview(spinner)
            self.spinner = spinner
        }
    }

    required init?(coder: NSCoder) { nil }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        spinner?.frame = spinnerRect
    }

    /// A border around the tile of the session you look at; a faint one while another app is in front.
    func drawFrontBorder() {
        guard let front else { return }
        let border = tilePath(bounds.insetBy(dx: 1.25, dy: 1.25))
        border.lineWidth = 2.5
        Palette.terracotta.withAlphaComponent(front == "active" ? 1 : 0.45).setStroke()
        border.stroke()
    }

    func drawNotificationDot() {
        if showsCount {
            drawPill(waiting > 99 ? "99+" : String(waiting), color: .systemRed)
        } else if status == "needs-me" {
            NSColor.systemRed.setFill()
            NSBezierPath(ovalIn: dotRect).fill()
        } else if team > 0 && status != "snoozed" {
            // Waiting for team: nothing waits on you, but a teammate owes the next step.
            NSColor.systemBlue.setFill()
            NSBezierPath(ovalIn: dotRect).fill()
        } else if status == "wip" || status == "shell" {
            drawPill("wip", color: .systemGray)
        }
    }

    func drawPill(_ text: String, color: NSColor) {
        let height = bounds.width * 0.38
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: height * 0.68, weight: .semibold), .foregroundColor: NSColor.white,
        ]
        let size = (text as NSString).size(withAttributes: attributes)
        let width = max(height, size.width + height * 0.55)
        let badge = NSRect(x: bounds.maxX - width, y: bounds.maxY - height, width: width, height: height)
        color.setFill()
        NSBezierPath(roundedRect: badge, xRadius: height / 2, yRadius: height / 2).fill()
        (text as NSString).draw(at: NSPoint(x: badge.midX - size.width / 2, y: badge.midY - size.height / 2), withAttributes: attributes)
    }
}

final class FaceView: TileView {
    private let face: Face
    private let image: NSImage?

    init(frame: NSRect, face: Face) {
        self.face = face
        image = face.image
        super.init(frame: frame, status: face.status, awakeStatus: face.awakeStatus, waiting: face.waiting, team: face.team, front: face.front)
    }

    required init?(coder: NSCoder) { nil }

    /// Under the cursor, a snoozed tile shows its own colors again.
    private var hovered = false {
        didSet {
            revealsSnoozed = hovered
            if hovered != oldValue && face.status == "snoozed" { needsDisplay = true }
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        // A tile built or moved under a resting cursor gets no mouseEntered.
        // The window's own mouse location is the last one inside it, so a cursor that left would count as still on the tile.
        if let window { hovered = bounds.contains(convert(window.convertPoint(fromScreen: NSEvent.mouseLocation), from: nil)) }
    }

    override func mouseEntered(with event: NSEvent) { hovered = true }
    override func mouseExited(with event: NSEvent) { hovered = false }

    override func draw(_ dirtyRect: NSRect) {
        let inner = bounds.insetBy(dx: 1, dy: 1)
        NSGraphicsContext.saveGraphicsState()
        // A snoozed tile is greyed out: faint and without color. Roost has closed its window to free memory.
        let snoozed = face.status == "snoozed" && !hovered
        if snoozed {
            NSGraphicsContext.current?.cgContext.setAlpha(0.45)
            NSGraphicsContext.current?.cgContext.beginTransparencyLayer(auxiliaryInfo: nil)
        }
        tilePath(inner).addClip()
        (face.color ?? Palette.tile).setFill()
        inner.fill()
        if let image {
            image.draw(in: inner, from: .zero, operation: .sourceOver, fraction: 1)
        } else {
            drawEmoji(face.emoji, in: inner)
        }
        if snoozed {
            NSColor.gray.setFill()
            inner.fill(using: .color)
            NSGraphicsContext.current?.cgContext.endTransparencyLayer()
        }
        NSGraphicsContext.restoreGraphicsState()
        drawFrontBorder()
        drawNotificationDot()
        // A teammate's tile: what waits on its owner, in grey, and the owner's initials.
        if face.remote, face.waiting == 0, face.waitingOthers > 0, !["working", "needs-me", "snoozed"].contains(face.status) {
            drawPill(face.waitingOthers > 99 ? "99+" : String(face.waitingOthers), color: .systemGray)
        }
        if let owner = face.owner { drawOwner(owner) }
        if face.showsAccount, let label = face.accountLabel { drawAccount(label, dpa: face.accountDpa) }
        if face.limited { drawLimit() }
    }

    /// "limit" in an orange pill at the top left: the last turn ended on the account's usage limit. Continue On moves it.
    private func drawLimit() {
        let height = bounds.width * 0.3
        let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: height * 0.62, weight: .semibold), .foregroundColor: NSColor.white]
        let text = "limit" as NSString
        let size = text.size(withAttributes: attributes)
        let badge = NSRect(x: bounds.minX, y: bounds.maxY - height, width: size.width + height * 0.55, height: height)
        NSColor.systemOrange.setFill()
        NSBezierPath(roundedRect: badge, xRadius: height / 2, yRadius: height / 2).fill()
        text.draw(at: NSPoint(x: badge.midX - size.width / 2, y: badge.midY - size.height / 2), withAttributes: attributes)
    }

    /// The account's name in a small dark label at the bottom left, after a green shield when the account has a DPA.
    private func drawAccount(_ name: String, dpa: Bool) {
        let height = max(9, (bounds.width * 0.26).rounded())
        let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: height * 0.66, weight: .semibold), .foregroundColor: Palette.cream]
        let shield = dpa
            ? NSImage(systemSymbolName: "checkmark.shield.fill", accessibilityDescription: "DPA")?
                .withSymbolConfiguration(NSImage.SymbolConfiguration(paletteColors: [.white, .systemGreen]))
            : nil
        let inset = height * 0.3
        let shieldWidth = shield == nil ? 0 : height * 0.78
        let room = bounds.width - 2 - inset * 2 - shieldWidth
        var text = name
        if (text as NSString).size(withAttributes: attributes).width > room {
            while text.count > 1 && ((text + "…") as NSString).size(withAttributes: attributes).width > room { text.removeLast() }
            text += "…"
        }
        let size = (text as NSString).size(withAttributes: attributes)
        let label = NSRect(x: bounds.minX + 1, y: bounds.minY + 1, width: min(bounds.width - 2, size.width + shieldWidth + inset * 2), height: height)
        NSGraphicsContext.saveGraphicsState()
        // The label keeps inside the tile's rounded corner.
        tilePath(bounds.insetBy(dx: 1, dy: 1)).addClip()
        NSColor.black.withAlphaComponent(0.62).setFill()
        NSBezierPath(roundedRect: label, xRadius: height / 2, yRadius: height / 2).fill()
        shield?.draw(in: NSRect(x: label.minX + inset * 0.7, y: label.minY + height * 0.14, width: height * 0.72, height: height * 0.72))
        (text as NSString).draw(at: NSPoint(x: label.minX + inset + shieldWidth, y: label.midY - size.height / 2), withAttributes: attributes)
        NSGraphicsContext.restoreGraphicsState()
    }

    /// The owner's picture, or their initials, in a round badge at the bottom right.
    private func drawOwner(_ owner: Person) {
        let side = bounds.width * 0.36
        let circle = NSRect(x: bounds.maxX - side, y: bounds.minY, width: side, height: side)
        NSColor.windowBackgroundColor.setFill()
        NSBezierPath(ovalIn: circle).fill()
        Palette.folder.setFill()
        let inner = circle.insetBy(dx: 1.5, dy: 1.5)
        NSBezierPath(ovalIn: inner).fill()
        if let image = owner.image {
            NSGraphicsContext.saveGraphicsState()
            NSBezierPath(ovalIn: inner).addClip()
            image.draw(in: inner, from: .zero, operation: .sourceOver, fraction: 1)
            NSGraphicsContext.restoreGraphicsState()
            return
        }
        if let emoji = owner.emoji {
            drawEmoji(emoji, in: inner.insetBy(dx: inner.width * 0.12, dy: inner.height * 0.12))
            return
        }
        let initials = owner.initials
        let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: side * 0.4, weight: .bold), .foregroundColor: Palette.cream]
        let size = (initials as NSString).size(withAttributes: attributes)
        (initials as NSString).draw(at: NSPoint(x: circle.midX - size.width / 2, y: circle.midY - size.height / 2), withAttributes: attributes)
    }
}

func drawEmoji(_ emoji: String, in rect: NSRect) {
    let text = NSAttributedString(string: emoji, attributes: [.font: NSFont.systemFont(ofSize: rect.height * 0.6)])
    let size = text.size()
    text.draw(at: NSPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2))
}

/// A folder tile with a small preview of its first four sessions.
final class TopicView: TileView {
    private let previews: [(image: NSImage?, emoji: String, color: NSColor?)]

    /// An open topic shows its sessions beside it, so only a closed one carries their border.
    init(frame: NSRect, members: [Face], collapsed: Bool) {
        previews = members.prefix(4).map { ($0.image, $0.emoji, $0.color) }
        let statuses = members.map(\.status)
        let waiting = members.filter { $0.status != "snoozed" && $0.status != "wip" }.reduce(0) { $0 + $1.waiting }
        let status = ["needs-me", "working", "wip", "shell"].first(where: statuses.contains) ?? "quiet"
        super.init(
            frame: frame, status: status,
            waiting: waiting, team: members.filter { $0.status != "snoozed" }.reduce(0) { $0 + $1.team },
            front: collapsed ? members.lazy.compactMap(\.front).first : nil)
    }

    required init?(coder: NSCoder) { nil }

    override func draw(_ dirtyRect: NSRect) {
        let inner = bounds.insetBy(dx: 1, dy: 1)
        NSGraphicsContext.saveGraphicsState()
        tilePath(inner).addClip()
        Palette.folder.setFill()
        inner.fill()
        let gap = inner.width * 0.07
        let cell = (inner.width - 3 * gap) / 2
        for (index, preview) in previews.enumerated() {
            let rect = NSRect(
                x: inner.minX + gap + CGFloat(index % 2) * (cell + gap),
                y: inner.maxY - (gap + cell) * CGFloat(index / 2 + 1), width: cell, height: cell)
            NSGraphicsContext.saveGraphicsState()
            tilePath(rect).addClip()
            (preview.color ?? Palette.tile).setFill()
            rect.fill()
            if let image = preview.image {
                image.draw(in: rect)
            } else {
                drawEmoji(preview.emoji, in: rect)
            }
            NSGraphicsContext.restoreGraphicsState()
        }
        NSGraphicsContext.restoreGraphicsState()
        drawFrontBorder()
        drawNotificationDot()
    }
}

/// A topic in wide mode: its name, with an arrow that shows whether it is open, and the count of its sessions when shut.
final class TopicLabelView: StripItemView {
    private let text: String

    init(frame: NSRect, name: String, members: [Face], collapsed: Bool) {
        text = collapsed ? "▸ \(name) · \(members.count)" : "▾ \(name)"
        super.init(frame: frame)
    }

    required init?(coder: NSCoder) { nil }

    override func draw(_ dirtyRect: NSRect) {
        let inner = bounds.insetBy(dx: 1, dy: 1)
        Palette.tile.withAlphaComponent(0.9).setFill()
        NSBezierPath(roundedRect: inner, xRadius: inner.height / 3, yRadius: inner.height / 3).fill()
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: max(10, (inner.height * 0.6).rounded()), weight: .semibold),
            .foregroundColor: Palette.cream, .paragraphStyle: style,
        ]
        let height = text.size(withAttributes: attributes).height
        text.draw(in: NSRect(x: inner.minX + 6, y: inner.midY - height / 2, width: inner.width - 12, height: height), withAttributes: attributes)
    }
}

/// The label beside a hovered picture, like the one the Dock shows. A session's notes follow below its status.
final class TooltipView: NSView {
    private static let arrow: CGFloat = 6
    private static let padding: CGFloat = 11
    private static let maxWidth: CGFloat = 360
    private static let lineStyle: NSParagraphStyle = {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        return style
    }()
    private static let notesStyle: NSParagraphStyle = {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byWordWrapping
        style.paragraphSpacing = 4
        return style
    }()
    private static let titleAttributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: NSColor.white, .paragraphStyle: lineStyle,
    ]
    private static let detailAttributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 11.5), .foregroundColor: NSColor.white.withAlphaComponent(0.7), .paragraphStyle: lineStyle,
    ]
    static let notesAttributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 12), .foregroundColor: NSColor.white.withAlphaComponent(0.92), .paragraphStyle: notesStyle,
    ]

    private var title = ""
    private var detail = ""
    private var notes = ""
    private var arrowY: CGFloat?

    func show(title: String, detail: String, notes: String, arrowY: CGFloat) {
        self.title = title
        self.detail = detail
        self.notes = notes
        self.arrowY = arrowY
        needsDisplay = true
    }

    private static func headerHeight(_ detail: String) -> CGFloat { detail.isEmpty ? 28 : 44 }

    static func notesHeight(_ notes: String, width: CGFloat) -> CGFloat {
        ceil((notes as NSString).boundingRect(
            with: NSSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: notesAttributes).height)
    }

    static func size(title: String, detail: String, notes: String) -> NSSize {
        let widest = max((title as NSString).size(withAttributes: titleAttributes).width, (detail as NSString).size(withAttributes: detailAttributes).width)
        guard !notes.isEmpty else {
            return NSSize(width: min(ceil(widest), maxWidth) + 2 * padding + arrow, height: headerHeight(detail))
        }
        return NSSize(width: maxWidth + 2 * padding + arrow, height: headerHeight(detail) + notesHeight(notes, width: maxWidth) + 12)
    }

    override func draw(_ dirtyRect: NSRect) {
        let pill = NSRect(x: Self.arrow, y: 0, width: bounds.width - Self.arrow, height: bounds.height)
        Palette.tooltip.setFill()
        NSBezierPath(roundedRect: pill, xRadius: 7, yRadius: 7).fill()
        let tip = min(max(arrowY ?? bounds.midY, Self.arrow + 6), bounds.height - Self.arrow - 6)
        let pointer = NSBezierPath()
        pointer.move(to: NSPoint(x: 0, y: tip))
        pointer.line(to: NSPoint(x: Self.arrow + 1, y: tip + Self.arrow))
        pointer.line(to: NSPoint(x: Self.arrow + 1, y: tip - Self.arrow))
        pointer.close()
        pointer.fill()

        let width = pill.width - 2 * Self.padding
        let x = pill.minX + Self.padding
        let top = bounds.height
        if detail.isEmpty {
            (title as NSString).draw(in: NSRect(x: x, y: top - 23, width: width, height: 18), withAttributes: Self.titleAttributes)
        } else {
            (title as NSString).draw(in: NSRect(x: x, y: top - 22, width: width, height: 18), withAttributes: Self.titleAttributes)
            (detail as NSString).draw(in: NSRect(x: x, y: top - 38, width: width, height: 16), withAttributes: Self.detailAttributes)
        }
        guard !notes.isEmpty else { return }
        let header = Self.headerHeight(detail)
        NSColor.white.withAlphaComponent(0.12).setFill()
        NSRect(x: x, y: top - header + 1, width: width, height: 1).fill()
        let height = Self.notesHeight(notes, width: width)
        (notes as NSString).draw(
            with: NSRect(x: x, y: top - header - 4 - height, width: width, height: height),
            options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: Self.notesAttributes)
    }
}

/// The stripe under the last session of an expanded topic.
final class TopicEndView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        Palette.folder.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 1, yRadius: 1).fill()
    }
}

final class FlashView: NSView {
    override func draw(_ dirtyRect: NSRect) {
        Palette.flash.withAlphaComponent(0.1).setFill()
        let outline = NSBezierPath(roundedRect: bounds.insetBy(dx: 4, dy: 4), xRadius: 12, yRadius: 12)
        outline.fill()
        outline.lineWidth = 8
        Palette.flash.setStroke()
        outline.stroke()
    }
}

// MARK: - Colors

extension NSAppearance {
    var isDark: Bool { bestMatch(from: [.aqua, .darkAqua]) == .darkAqua }
}

extension NSColor {
    /// A color from "#rrggbb".
    convenience init(hex: String) {
        let value = UInt32(hex.dropFirst(), radix: 16) ?? 0
        self.init(srgbRed: CGFloat((value >> 16) & 0xff) / 255, green: CGFloat((value >> 8) & 0xff) / 255, blue: CGFloat(value & 0xff) / 255, alpha: 1)
    }
}

// MARK: - Menus and text input

final class ActionItem: NSMenuItem {
    private let handler: () -> Void

    init(_ title: String, handler: @escaping () -> Void) {
        self.handler = handler
        super.init(title: title, action: #selector(run), keyEquivalent: "")
        target = self
    }

    required init(coder: NSCoder) { fatalError("ActionItem is built in code") }

    @objc private func run() { handler() }
}

final class KeyablePanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

/// A one-line text field beside a tile. Enter or clicking away saves, and Esc cancels.
final class TitleEditor: NSObject, NSTextFieldDelegate, NSWindowDelegate {
    private let panel: KeyablePanel
    private let field: NSTextField
    private let onCommit: (String) -> Void
    private let onClose: () -> Void
    private let previousApp = NSWorkspace.shared.frontmostApplication
    private var isDone = false

    init(text: String, placeholder: String, beside tile: NSRect, onCommit: @escaping (String) -> Void, onClose: @escaping () -> Void) {
        let size = NSSize(width: 320, height: 28)
        panel = KeyablePanel(
            contentRect: NSRect(origin: NSPoint(x: tile.maxX + 8, y: tile.midY - size.height / 2), size: size),
            styleMask: [.borderless], backing: .buffered, defer: false)
        field = NSTextField(frame: NSRect(origin: .zero, size: size))
        self.onCommit = onCommit
        self.onClose = onClose
        super.init()
        field.stringValue = text
        field.placeholderString = placeholder
        field.font = NSFont.systemFont(ofSize: 13)
        field.bezelStyle = .roundedBezel
        field.delegate = self
        panel.level = .statusBar
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.isReleasedWhenClosed = false
        panel.delegate = self
        panel.contentView = field
    }

    func show() {
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(field)
        field.currentEditor()?.selectAll(nil)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        if selector == #selector(NSResponder.insertNewline(_:)) {
            end(save: true)
            return true
        }
        if selector == #selector(NSResponder.cancelOperation(_:)) {
            end(save: false)
            return true
        }
        return false
    }

    func windowDidResignKey(_ notification: Notification) { end(save: true) }

    private func end(save: Bool) {
        guard !isDone else { return }
        isDone = true
        let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        panel.close()
        if save { onCommit(text) }
        previousApp?.activate()
        onClose()
    }
}

/// A date and time picker beside a tile. Enter or Set saves, Esc or clicking away cancels.
final class DateEditor: NSObject, NSWindowDelegate {
    private final class Panel: NSPanel {
        override var canBecomeKey: Bool { true }
        var onCancel: () -> Void = {}
        override func cancelOperation(_ sender: Any?) { onCancel() }
    }

    private let panel: Panel
    private let picker: NSDatePicker
    private let onCommit: (Date) -> Void
    private let onClose: () -> Void
    private let previousApp = NSWorkspace.shared.frontmostApplication
    private var isDone = false

    init(date: Date, beside tile: NSRect, onCommit: @escaping (Date) -> Void, onClose: @escaping () -> Void) {
        let size = NSSize(width: 260, height: 40)
        panel = Panel(
            contentRect: NSRect(origin: NSPoint(x: tile.maxX + 8, y: tile.midY - size.height / 2), size: size),
            styleMask: [.borderless], backing: .buffered, defer: false)
        picker = NSDatePicker(frame: NSRect(x: 8, y: 8, width: 170, height: 24))
        self.onCommit = onCommit
        self.onClose = onClose
        super.init()
        picker.datePickerStyle = .textFieldAndStepper
        picker.datePickerElements = [.yearMonthDay, .hourMinute]
        picker.dateValue = date
        let button = NSButton(title: "Set", target: self, action: #selector(save))
        button.keyEquivalent = "\r"
        button.bezelStyle = .rounded
        button.frame = NSRect(x: 186, y: 6, width: 66, height: 28)
        let box = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        box.material = .popover
        box.state = .active
        box.wantsLayer = true
        box.layer?.cornerRadius = 8
        box.addSubview(picker)
        box.addSubview(button)
        panel.level = .statusBar
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.isReleasedWhenClosed = false
        panel.delegate = self
        panel.contentView = box
        panel.onCancel = { [weak self] in self?.end(save: false) }
    }

    func show() {
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(picker)
    }

    @objc private func save() { end(save: true) }

    func windowDidResignKey(_ notification: Notification) { end(save: false) }

    private func end(save: Bool) {
        guard !isDone else { return }
        isDone = true
        panel.close()
        if save { onCommit(picker.dateValue) }
        previousApp?.activate()
        onClose()
    }
}

// MARK: - App

/// The website, where a circle admin subscribes.
let siteURL = URL(string: "https://roostmac.com/")!

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var strips: [NSPanel] = []
    private var flashes: [NSPanel] = []
    private var faces: [Face] = []
    private var topics: [Topic] = []
    /// Roost multiplayer: the account, the circles and their members, the filter and the layout you follow.
    private var cloud: [String: Any] = [:]
    /// What the adapters can start, for the + menu: { via, id, label, folder }, in the snapshot's order.
    private var starts: [[String: Any]] = []
    /// Every Claude account on the Mac, personal first: { name, label, org (short), plan, dpa }.
    private var accounts: [[String: Any]] = []
    /// The folders where a session starts only on an account with a DPA; a folder inside one counts too.
    private var dpaFolders: [String] = []
    private var signature = ""
    private var terminalFailed = false
    private var latest: [String: Face] = [:]
    private var appliesNextPoll = false
    /// The session you just clicked, until Terminal confirms it: a poll in flight still names the old tab.
    private var clickedFront: (id: String, until: Date)?
    /// How many tiles of the This week folder head the strip; a drag counts its slots after them.
    private var weekTiles = 0
    private var editor: TitleEditor?
    private var dateEditor: DateEditor?

    /// Wide mode shows the strip as a grid of three tiles per row, so every topic can stay open.
    private var isWide: Bool {
        get { UserDefaults.standard.bool(forKey: "wideMode") }
        set { UserDefaults.standard.set(newValue, forKey: "wideMode") }
    }

    /// A click on the rooster folds every other tile into it, and the next click brings them back.
    private var isFolded: Bool {
        get { UserDefaults.standard.bool(forKey: "stripFolded") }
        set { UserDefaults.standard.set(newValue, forKey: "stripFolded") }
    }
    private var isFolding = false

    private var perchOffset: NSPoint {
        get {
            let defaults = UserDefaults.standard
            guard defaults.object(forKey: "perchX") != nil else { return NSPoint(x: 8, y: 34) }
            return NSPoint(x: defaults.double(forKey: "perchX"), y: defaults.double(forKey: "perchY"))
        }
        set {
            UserDefaults.standard.set(newValue.x, forKey: "perchX")
            UserDefaults.standard.set(newValue.y, forKey: "perchY")
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        layoutStrips()
        NotificationCenter.default.addObserver(
            self, selector: #selector(screensChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)
        startServerIfNeeded()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// The server is a process of its own. Left running after a quit, it keeps the old state in memory, writes it over
    /// any change made while Roost is closed, and serves the old code to a rebuilt app. It saves before it stops.
    func applicationWillTerminate(_ notification: Notification) {
        var request = URLRequest(url: serverURL.appendingPathComponent("api/stop"), timeoutInterval: 2)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = Data("{}".utf8)
        let done = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { _, _, _ in done.signal() }.resume()
        _ = done.wait(timeout: .now() + 2)
    }

    @objc private func screensChanged() { layoutStrips() }

    /// Without these menu items, Cmd+C, Cmd+V and Cmd+Q do nothing in a text field.
    private func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Quit Roost", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        NSApp.mainMenu = main
    }

    // MARK: Strip layout

    private func layoutStrips() {
        let screens = NSScreen.screens
        while strips.count > screens.count { strips.removeLast().close() }
        while strips.count < screens.count {
            strips.append(makeOverlayPanel(frame: NSRect(x: 0, y: 0, width: 40, height: 40)))
        }
        for (panel, screen) in zip(strips, screens) {
            layout(strip: panel, on: screen)
        }
    }

    /// Opens or shuts a topic and saves the new state; the rebuilt strip animates the change.
    private func setCollapsed(_ topicId: String, _ collapsed: Bool) {
        guard let index = topics.firstIndex(where: { $0.id == topicId }) else { return }
        topics[index].collapsed = collapsed
        signature = currentSignature(faces: faces, topics: topics)
        post("api/topics/\(topicId)", ["collapsed": collapsed])
        layoutStrips()
    }

    /// Picks the largest tile size at which the rooster, every entry and the plus tile fit on the smallest screen.
    /// The rooster sits on top, then one tile per topic and visible session, then the plus tile.
    private func layout(strip panel: NSPanel, on screen: NSScreen) {
        let visible = screen.visibleFrame
        let offset = perchOffset
        let room = visible.maxY - offset.y - floorOf(screen) - stripBottomMargin
        let week = weekEntries()
        let all = week + entries(faces: shownFaces, topics: topics)
        let columns = isWide ? wideColumns : 1
        // A topic and its sessions share a group, so in wide mode each topic starts a row, under its name.
        let slots = all.enumerated().map { index, entry -> (group: String, header: Bool) in
            if case .topic(let topic, _) = entry { return (index < week.count ? "week" : topic.id, isWide) }
            return (index < week.count ? "week" : entry.memberOf ?? "loose", false)
        }
        // In the single column the rooster tops the strip and the plus tile ends it; in wide mode they share the top row.
        // The extra gap leaves room for a stripe under the last topic.
        let heightOf = { (count: Int, tiles: TileMetrics) in
            let ends = [(group: String, header: Bool)](repeating: ("ends", false), count: 2)
            let all = self.isWide ? ends + slots.prefix(count) : [ends[0]] + slots.prefix(count) + ends.dropFirst()
            return gridCells(all, columns: columns, metrics: tiles).height + (self.isWide ? 0 : tiles.gap)
        }
        // Like the Dock: the largest tiles at which every entry fits, and at the smallest size the rest is cut off.
        // Half points, so the grid ends within a few points of the bottom.
        var size = min(floor(room / CGFloat(minimumTileCount)), largestTile)
        while size > smallestTile && heightOf(all.count, TileMetrics(size: size)) > room { size -= 0.5 }
        let tiles = TileMetrics(size: max(size, smallestTile))
        var count = all.count
        while count > 0 && heightOf(count, tiles) > room { count -= 1 }
        let shown = isFolded ? [] : Array(all.prefix(count))
        weekTiles = min(week.count, shown.count)
        let height = isFolded ? tiles.size : heightOf(count, tiles)
        let width = isFolded ? tiles.size : CGFloat(columns) * tiles.step - tiles.gap
        let old = panel.contentView as? StripView
        let oldTiles = old?.snapshot() ?? [:]
        panel.setFrame(NSRect(x: visible.minX + offset.x, y: visible.maxY - offset.y - height, width: width, height: height), display: false)

        let content = StripView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        content.metrics = tiles
        content.columns = columns
        content.leading = isWide ? 2 : 1
        content.foldsIntoRooster = isFolding
        content.onReorder = { [weak self] from, to in self?.reorder(from: from, to: to) }
        let itemFrame = NSRect(x: 0, y: 0, width: tiles.size, height: tiles.size)

        let rooster = RoosterView(frame: itemFrame)
        rooster.onClick = { [weak self] in
            guard let self else { return }
            self.isFolded.toggle()
            self.isFolding = true
            self.layoutStrips()
            self.isFolding = false
        }
        rooster.onMenu = { [weak self] event, view in self?.showRoosterMenu(event, view) }
        rooster.onMoved = { [weak self, weak panel] in
            guard let self, let panel else { return }
            self.remember(position: panel)
            DispatchQueue.main.async { self.layoutStrips() }
        }
        content.add(item: rooster, title: "Roost", group: "ends") { [weak self] in self?.summary ?? "" }
        let addPlus = { [weak self] in
            let plus = PlusView(frame: itemFrame)
            plus.onClick = { [weak self, weak plus] in
                if let self, let plus { self.showStartMenu(beside: plus) }
            }
            plus.onMenu = { [weak self] _, view in self?.showStartMenu(beside: view) }
            content.add(item: plus, title: "New Session", group: "ends") { "Start Claude in a folder" }
        }
        if isWide && !isFolded { addPlus() }

        for (index, entry) in shown.enumerated() {
            let inWeek = index < week.count
            switch entry {
            case .face(let face):
                let view = FaceView(frame: itemFrame, face: face)
                view.canReorder = !inWeek
                view.onClick = { [weak self] in
                    self?.showFront(face.id)
                    // A parked session resumes, and a refusal says why.
                    if face.parked { self?.openParked(face) } else { self?.post("api/sessions/\(face.id)/open") }
                }
                view.onMenu = { [weak self] event, view in self?.showMenu(for: face, event, view) }
                let next = index + 1 < shown.count ? shown[index + 1].memberOf : nil
                // A copy has an id of its own, so a topic that folds shut does not fold it too.
                content.add(item: view, title: face.title, sessionId: inWeek ? weekCopyId(face.id) : face.id,
                            endsTopic: inWeek ? index == week.count - 1 : face.topic != nil && next != face.topic,
                            notes: inWeek ? agendaText([face]) { $0.dueThisWeek } : face.notes, group: slots[index].group) { [weak self] in (self?.latest[face.id] ?? face).detail }
            case .topic(let topic, let members) where inWeek:
                let view = topicView(topic, members: members, frame: itemFrame)
                view.canReorder = false
                view.onClick = { [weak self] in self?.setWeekCollapsed(!topic.collapsed) }
                content.add(item: view, title: topic.name, notes: agendaText(members) { $0.dueThisWeek }, group: slots[index].group,
                            header: slots[index].header) {
                    "\(members.count) session\(members.count == 1 ? "" : "s") with something due before Monday"
                }
            case .topic(let topic, let members):
                let view = topicView(topic, members: members, frame: itemFrame)
                view.onClick = { [weak self] in self?.setCollapsed(topic.id, !topic.collapsed) }
                view.onMenu = { [weak self] event, view in self?.showMenu(for: topic, event, view) }
                content.add(item: view, title: topic.name, group: slots[index].group, header: slots[index].header) { [weak self] in
                    topicDetail(members.map { self?.latest[$0.id] ?? $0 }, collapsed: topic.collapsed)
                }
            }
        }
        if !isWide && !isFolded { addPlus() }
        old?.handOver(to: content, tiles: oldTiles)
        panel.contentView = content
        showUnlessFullscreen(panel, on: screen)
    }

    /// A fullscreen video or app covers its screen, so the strip on that screen steps aside until it leaves.
    private func showUnlessFullscreen(_ panel: NSPanel, on screen: NSScreen) {
        if isFullscreen(screen) { panel.orderOut(nil) } else if !panel.isVisible { panel.orderFrontRegardless() }
    }

    private func hideOverFullscreen() {
        for (panel, screen) in zip(strips, NSScreen.screens) { showUnlessFullscreen(panel, on: screen) }
    }

    /// True when the screen shows a fullscreen space. macOS takes the Dock's window off such a space,
    /// and the fullscreen app spans the screen's full width; its toolbar may push the page window down.
    private func isFullscreen(_ screen: NSScreen) -> Bool {
        guard let primary = NSScreen.screens.first,
            let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        else { return false }
        let frame = screen.frame
        let whole = CGRect(x: frame.minX, y: primary.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
        let me = ProcessInfo.processInfo.processIdentifier
        let rects = windows.compactMap { window -> (owner: String, layer: Int, pid: Int32, rect: CGRect)? in
            guard let bounds = window[kCGWindowBounds as String] as? NSDictionary, let rect = CGRect(dictionaryRepresentation: bounds) else { return nil }
            return (window[kCGWindowOwnerName as String] as? String ?? "", window[kCGWindowLayer as String] as? Int ?? 0,
                    window[kCGWindowOwnerPID as String] as? Int32 ?? 0, rect)
        }
        let dockHere = rects.contains { $0.owner == "Dock" && $0.layer == 20 && $0.rect == whole }
        let spanning = rects.contains { $0.layer == 0 && $0.pid != me && $0.rect.minX == whole.minX && $0.rect.width == whole.width && $0.rect.intersects(whole) }
        return !dockHere && spanning
    }

    /// The lowest point the strip may reach. A Dock at the bottom keeps the whole width of its band out of the visible frame,
    /// but it sits in the middle: unless its icons reach the strip, the strip may go down to the screen's edge.
    private func floorOf(_ screen: NSScreen) -> CGFloat {
        let visible = screen.visibleFrame
        guard visible.minY > screen.frame.minY, let dock = UserDefaults(suiteName: "com.apple.dock") else { return visible.minY }
        let pinned = (dock.array(forKey: "persistent-apps") as? [[String: Any]] ?? []).compactMap {
            ($0["tile-data"] as? [String: Any])?["bundle-identifier"] as? String
        }
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.compactMap(\.bundleIdentifier)
        let others = (dock.array(forKey: "persistent-others") ?? []).count
        // Finder, the Trash, three recent apps and the dividers on top of the apps and folders.
        let icons = CGFloat(Set(pinned + running).count + others + 6)
        let tile = dock.double(forKey: "tilesize") > 0 ? CGFloat(dock.double(forKey: "tilesize")) : 48
        let dockLeft = screen.frame.midX - icons * tile * 1.1 / 2
        // The widest strip: three of the largest tiles.
        let stripRight = visible.minX + perchOffset.x + CGFloat(wideColumns) * largestTile * 1.15
        return dockLeft > stripRight ? screen.frame.minY : visible.minY
    }

    /// A folder tile in the single column; in wide mode the topic's name above its sessions.
    private func topicView(_ topic: Topic, members: [Face], frame: NSRect) -> StripItemView {
        isWide ? TopicLabelView(frame: frame, name: topic.name, members: members, collapsed: topic.collapsed)
            : TopicView(frame: frame, members: members, collapsed: topic.collapsed)
    }

    private var summary: String {
        if terminalFailed { return "Cannot read Terminal. Allow it in Privacy & Security, Automation." }
        let needing = faces.filter { $0.status == "needs-me" }.count
        let working = faces.filter { $0.status == "working" }.count
        let snoozed = faces.filter { $0.status == "snoozed" }.count
        var parts = [needing == 0 ? "Nobody needs you" : "\(needing) need\(needing == 1 ? "s" : "") you"]
        if working > 0 { parts.append("\(working) working") }
        let wip = faces.filter { $0.status == "wip" }.count
        if wip > 0 { parts.append("\(wip) work in progress") }
        if snoozed > 0 { parts.append("\(snoozed) snoozed") }
        return parts.joined(separator: " · ")
    }

    /// One offset from the top-left corner serves every screen.
    private func remember(position panel: NSPanel) {
        guard let visible = (panel.screen ?? NSScreen.main)?.visibleFrame else { return }
        let topPadding = (panel.contentView as? StripView)?.topPadding ?? 0
        perchOffset = NSPoint(x: panel.frame.minX - visible.minX, y: visible.maxY - (panel.frame.maxY - topPadding))
    }

    /// Applies a drop locally at once, then saves the order and any change of topic.
    /// Every session has a tile. A snoozed one shows greyed out, in its place.
    private var shownFaces: [Face] { faces }


    private var weekCollapsed: Bool {
        get { UserDefaults.standard.object(forKey: "thisWeekCollapsed") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "thisWeekCollapsed") }
    }

    private func weekCopyId(_ id: String) -> String { "\(thisWeekTopicId):\(id)" }

    /// Folds the This week folder open or shut, like a topic.
    private func setWeekCollapsed(_ collapsed: Bool) {
        weekCollapsed = collapsed
        layoutStrips()
    }

    /// A folder on top with a copy of every session that has something due this week, soonest first.
    private func weekEntries() -> [Entry] {
        let members = shownFaces.filter { !$0.dueThisWeek.isEmpty }.sorted { $0.dueThisWeek[0].at < $1.dueThisWeek[0].at }
        guard !members.isEmpty else { return [] }
        let topic = Topic(id: thisWeekTopicId, name: "This week", collapsed: weekCollapsed)
        return [.topic(topic, members: members)] + (topic.collapsed ? [] : members.map(Entry.face))
    }

    private func reorder(from slot: Int, to target: Int) {
        let (from, to) = (slot - weekTiles, target - weekTiles)
        var list = entries(faces: shownFaces, topics: topics)
        guard from != to, list.indices.contains(from), list.indices.contains(to) else {
            layoutStrips()
            return
        }
        let moved = list.remove(at: from)
        list.insert(moved, at: to)

        var movedTopic: String?
        if case .topic(let topic, _) = moved { movedTopic = topic.id }
        var ids: [String] = []
        for entry in list {
            switch entry {
            case .topic(let topic, let members):
                // An expanded topic's sessions have their own tiles, except when the topic itself moves.
                if topic.collapsed || topic.id == movedTopic { ids += members.map(\.id) }
            case .face(let face):
                if face.topic == nil || face.topic != movedTopic { ids.append(face.id) }
            }
        }

        let byId = Dictionary(uniqueKeysWithValues: faces.map { ($0.id, $0) })
        faces = ids.compactMap { byId[$0] }
        post("api/order", ["ids": ids])

        if case .face(let face) = moved {
            let joined = topicAfterDrop(of: face, at: to, in: list)
            if joined != face.topic, let index = faces.firstIndex(where: { $0.id == face.id }) {
                faces[index].topic = joined
                post("api/sessions/\(face.id)", ["topic": joined ?? NSNull()])
            }
        }
        signature = currentSignature(faces: faces, topics: topics)
        layoutStrips()
    }

    /// A tile joins a topic when it lands under the topic's tile or between two of its sessions.
    private func topicAfterDrop(of face: Face, at index: Int, in list: [Entry]) -> String? {
        let above = index > 0 ? list[index - 1] : nil
        let below = index + 1 < list.count ? list[index + 1] : nil
        if case .topic(let topic, _)? = above, !topic.collapsed { return topic.id }
        if let topic = above?.memberOf, topic == below?.memberOf { return topic }
        if let own = face.topic, above?.memberOf == own { return own }
        return nil
    }

    // MARK: Menus

    private func showRoosterMenu(_ event: NSEvent, _ view: NSView) {
        let menu = NSMenu()
        let wide = ActionItem("Wide Mode") { [weak self] in
            guard let self else { return }
            self.isWide.toggle()
            self.layoutStrips()
        }
        wide.state = isWide ? .on : .off
        menu.addItem(wide)
        menu.addItem(ActionItem("Restart All Sessions…") { [weak self] in self?.confirmRestartAll() })
        menu.addItem(ActionItem("Connect to Claude Code…") { [weak self] in self?.connectClaude() })
        menu.addItem(ActionItem("Show Accounts") { [weak self] in self?.call("api/accounts/show", [:]) })
        menu.addItem(accountsMenu())
        menu.addItem(.separator())
        menu.addItem(circlesMenu(beside: view))
        if cloud["signedIn"] as? Bool == true, !cloudCircles.isEmpty {
            menu.addItem(showMenu())
            if cloud["follow"] as? Bool == false, let name = cloud["followName"] as? String {
                menu.addItem(ActionItem("Reset to \(name)'s Order") { [weak self] in self?.call("api/cloud/settings", ["follow": true]) })
            }
        }
        menu.addItem(.separator())
        menu.addItem(ActionItem("Quit Roost") { NSApp.terminate(nil) })
        NSMenu.popUpContextMenu(menu, with: event, for: view)
    }

    // MARK: Setup

    /// The first time, Roost offers to add its skill and hook to Claude Code, so sessions set their own pictures, notes and badges.
    private func offerClaudeSetup() {
        guard !UserDefaults.standard.bool(forKey: "claudeSetupAsked") else { return }
        UserDefaults.standard.set(true, forKey: "claudeSetupAsked")
        connectClaude()
    }

    private func connectClaude() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Connect Roost to Claude Code?"
        alert.informativeText = "Roost adds the roost skill to ~/.claude/skills and a hook to ~/.claude/settings.json (a backup is kept). Then each session sets its own picture, color and notes, and its badge counts what waits for you. Sessions that start after this pick it up."
        alert.addButton(withTitle: "Connect")
        alert.addButton(withTitle: "Not Now")
        guard alert.runModal() == .alertFirstButtonReturn, let (node, root) = serverPaths() else { return }
        let setup = Process()
        setup.executableURL = URL(fileURLWithPath: node)
        setup.arguments = ["\(root)/src/setup.js", root, node]
        let output = Pipe()
        setup.standardOutput = output
        setup.standardError = output
        let done = NSAlert()
        do {
            try setup.run()
            setup.waitUntilExit()
            let text = String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            done.messageText = setup.terminationStatus == 0 ? "Roost is connected to Claude Code" : "Roost could not connect to Claude Code"
            done.informativeText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        } catch {
            done.messageText = "Roost could not connect to Claude Code"
            done.informativeText = error.localizedDescription
        }
        done.runModal()
    }

    /// Terminal quits and opens every Claude session in it again, for a Terminal setting that needs a fresh start.
    private func confirmRestartAll() {
        URLSession.shared.dataTask(with: serverURL.appendingPathComponent("api/restart-all")) { [weak self] data, _, _ in
            let plan = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            DispatchQueue.main.async { self?.askRestartAll(plan) }
        }.resume()
    }

    private func askRestartAll(_ plan: [String: Any]) {
        let count = plan["sessions"] as? Int ?? 0
        let busy = plan["busy"] as? [String] ?? []
        let alert = NSAlert()
        if plan["running"] as? Bool == true {
            alert.messageText = "A restart is already running."
            alert.runModal()
            return
        }
        guard count > 0 else {
            alert.messageText = "No Claude session runs in a Terminal tab."
            alert.runModal()
            return
        }
        alert.messageText = "Restart \(count) Claude session\(count == 1 ? "" : "s")?"
        let rearm = plan["rearm"] as? Int ?? 0
        var info = "Terminal quits, then opens each session again where it was. Sessions in screen, such as agents, keep running."
        if rearm > 0 { info += " \(rearm) had background work, such as a shell, a loop or open items; they get a prompt to start it again." }
        if !busy.isEmpty { info += "\n\nWorking now: \(busy.joined(separator: ", ")). Restarting now stops their turn." }
        let others = plan["others"] as? [String] ?? []
        if !others.isEmpty { info += "\n\nThese other tabs close, and what runs in them stops:\n" + others.map { "• \($0)" }.joined(separator: "\n") }
        let viewers = plan["viewers"] as? Int ?? 0
        if viewers > 0 { info += "\n\n\(viewers) agent viewer tab\(viewers == 1 ? "" : "s") close; the agents keep running." }
        alert.informativeText = info
        if !busy.isEmpty { alert.addButton(withTitle: "Restart When Done") }
        alert.addButton(withTitle: "Restart Now")
        alert.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        let answer = alert.runModal()
        let first = NSApplication.ModalResponse.alertFirstButtonReturn
        let second = NSApplication.ModalResponse(rawValue: first.rawValue + 1)
        if busy.isEmpty, answer == first { post("api/restart-all", ["force": true]) }
        if !busy.isEmpty, answer == first { post("api/restart-all", ["wait": true]) }
        if !busy.isEmpty, answer == second { post("api/restart-all", ["force": true]) }
    }

    /// The menu waits for the folder list and the recent sessions, so it opens at the tile rather than at the click event.
    private func showStartMenu(beside view: NSView) {
        var locations: [String] = []
        var recent: [[String: Any]] = []
        let group = DispatchGroup()
        group.enter()
        URLSession.shared.dataTask(with: serverURL.appendingPathComponent("api/locations")) { data, _, _ in
            let root = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            locations = root?["locations"] as? [String] ?? []
            group.leave()
        }.resume()
        group.enter()
        URLSession.shared.dataTask(with: serverURL.appendingPathComponent("api/recent")) { data, _, _ in
            let root = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            recent = root?["sessions"] as? [[String: Any]] ?? []
            group.leave()
        }.resume()
        group.notify(queue: .main) { [weak self, weak view] in
            guard let self, let view, view.window != nil else { return }
            self.startMenu(locations, recent: recent).popUp(positioning: nil, at: point(view.bounds.maxX + 4, view.bounds.maxY), in: view)
        }
    }

    private func menuItem(_ name: String, note: String, action: @escaping () -> Void) -> ActionItem {
        let item = ActionItem(name, handler: action)
        let title = NSMutableAttributedString(string: name, attributes: [.font: NSFont.menuFont(ofSize: 0)])
        title.append(NSAttributedString(string: "  \(note)", attributes: [.font: NSFont.menuFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor]))
        item.attributedTitle = title
        return item
    }

    /// One item per folder, as its name and its parent's path.
    private func addLocations(_ locations: [String], to menu: NSMenu, start: @escaping (String) -> Void) {
        for path in locations {
            let parent = ((path as NSString).deletingLastPathComponent as NSString).abbreviatingWithTildeInPath
            let name = (path as NSString).lastPathComponent
            let short = name.count > 60 ? String(name.prefix(59)) + "…" : name
            menu.addItem(menuItem(short, note: parent) { start(path) })
        }
    }

    private func startMenu(_ locations: [String], recent: [[String: Any]]) -> NSMenu {
        let menu = NSMenu()
        addLocations(locations, to: menu) { [weak self] path in self?.start(in: path) }
        // With more than one account, each folder asks which one, every time: there is no default per folder.
        if accounts.count > 1 {
            for item in menu.items { item.submenu = accountMenu(for: locations[menu.index(of: item)]) }
        }
        if !locations.isEmpty { menu.addItem(.separator()) }
        // What the other apps can start: one that takes a folder has the same folders, and No folder.
        for start in starts {
            guard let via = start["via"] as? String, let id = start["id"] as? String, let label = start["label"] as? String else { continue }
            let run = { [weak self] (cwd: String?) in
                var body: [String: Any] = ["via": via, "id": id]
                if let cwd { body["cwd"] = cwd }
                self?.call("api/start", body)
            }
            guard start["folder"] as? Bool == true else {
                menu.addItem(ActionItem(label) { run(nil) })
                continue
            }
            let item = NSMenuItem(title: label, action: nil, keyEquivalent: "")
            let submenu = NSMenu()
            addLocations(locations, to: submenu) { path in run(path) }
            if !locations.isEmpty { submenu.addItem(.separator()) }
            submenu.addItem(ActionItem("No folder") { run(nil) })
            item.submenu = submenu
            menu.addItem(item)
        }
        if !starts.isEmpty { menu.addItem(.separator()) }
        let sessions = recent.compactMap { session -> (id: String, title: String, at: Double)? in
            guard let id = session["id"] as? String, let title = session["title"] as? String, let at = session["lastAt"] as? Double else { return nil }
            return (id, title, at)
        }
        if !sessions.isEmpty {
            let item = NSMenuItem(title: "Recent", action: nil, keyEquivalent: "")
            let submenu = NSMenu()
            for session in sessions {
                let short = session.title.count > 60 ? String(session.title.prefix(59)) + "…" : session.title
                submenu.addItem(menuItem(short, note: Self.when(session.at)) { [weak self] in
                    self?.call("api/resume", ["id": session.id])
                })
            }
            item.submenu = submenu
            menu.addItem(item)
        }
        let snoozed = faces.filter { $0.status == "snoozed" }
        if !snoozed.isEmpty {
            let item = NSMenuItem(title: "Snoozed", action: nil, keyEquivalent: "")
            let submenu = NSMenu()
            for face in snoozed {
                let short = face.title.count > 60 ? String(face.title.prefix(59)) + "…" : face.title
                let entry = menuItem(short, note: face.snoozeNote) {}
                let actions = NSMenu()
                actions.addItem(ActionItem("Wake") { [weak self] in self?.wake(face) })
                actions.addItem(ActionItem("Open") { [weak self] in self?.openParked(face) })
                entry.submenu = actions
                submenu.addItem(entry)
            }
            item.submenu = submenu
            menu.addItem(item)
        }
        if accounts.count > 1 {
            let item = NSMenuItem(title: "New Location", action: nil, keyEquivalent: "")
            let submenu = NSMenu()
            for (name, label) in accountNames { submenu.addItem(ActionItem("On \(label)…") { [weak self] in self?.chooseLocation(account: name) }) }
            item.submenu = submenu
            menu.addItem(item)
        } else {
            menu.addItem(ActionItem("New Location…") { [weak self] in self?.chooseLocation() })
        }
        return menu
    }

    // MARK: Accounts

    /// Each account's name, which the server takes, and its label, which the menus show.
    private var accountNames: [(name: String, label: String)] { accounts.compactMap { account in (account["name"] as? String).map { ($0, Self.label(of: account)) } } }

    private static func label(of account: [String: Any]) -> String { account["label"] as? String ?? account["name"] as? String ?? "" }

    /// Whether the folder, or a folder it is in, is marked. Case does not count, as on APFS; the server decides by the folder itself.
    private func requiresDpa(_ path: String) -> Bool {
        let path = path.lowercased()
        return dpaFolders.contains { let folder = $0.lowercased(); return path == folder || path.hasPrefix(folder == "/" ? "/" : folder + "/") }
    }

    /// A folder's accounts: each starts Claude there on it. A folder that requires a DPA shows the others disabled, and why.
    private func accountMenu(for path: String) -> NSMenu {
        let menu = NSMenu()
        let dpaOnly = requiresDpa(path)
        for account in accounts {
            guard let name = account["name"] as? String else { continue }
            let label = Self.label(of: account)
            let dpa = account["dpa"] as? Bool ?? false
            if dpaOnly && !dpa {
                menu.addItem(noDpaItem(label))
            } else {
                menu.addItem(menuItem(label, note: dpa ? "DPA" : "") { [weak self] in self?.start(in: path, account: name) })
            }
        }
        menu.addItem(.separator())
        menu.addItem(dpaItem(for: path))
        return menu
    }

    /// An account a folder that requires a DPA does not take: disabled, and why.
    private func noDpaItem(_ name: String) -> NSMenuItem {
        let item = NSMenuItem(title: name, action: nil, keyEquivalent: "")
        let title = NSMutableAttributedString(string: name, attributes: [.font: NSFont.menuFont(ofSize: 0), .foregroundColor: NSColor.disabledControlTextColor])
        title.append(NSAttributedString(string: "  no DPA: this folder requires one", attributes: [.font: NSFont.menuFont(ofSize: 11), .foregroundColor: NSColor.disabledControlTextColor]))
        item.attributedTitle = title
        return item
    }

    /// The other apps that can start a session in a folder: Continue On offers each for this session's work.
    private func continueApps(_ face: Face) -> [[String: Any]] {
        guard face.cwd != nil, !face.mcp, !face.remote else { return [] }
        return starts.filter { $0["folder"] as? Bool == true && $0["app"] is String && $0["via"] as? String != face.via }
    }

    /// Continue On ▸ <account>: the same conversation on another Claude account, in the same folder. Below the accounts,
    /// the other apps: a new session there from this one's handoff brief. A folder that requires a DPA shows the accounts
    /// without one, and the other apps, disabled.
    private func continueOnItem(_ face: Face) -> NSMenuItem {
        let item = NSMenuItem(title: "Continue On", action: nil, keyEquivalent: "")
        let menu = NSMenu()
        let dpaOnly = face.cwd.map(requiresDpa) ?? false
        if face.canContinueOn, accounts.count > 1, let from = face.account {
            for account in accounts {
                guard let name = account["name"] as? String, name != from else { continue }
                let label = Self.label(of: account)
                let dpa = account["dpa"] as? Bool ?? false
                menu.addItem(dpaOnly && !dpa ? noDpaItem(label) : menuItem(label, note: dpa ? "DPA" : "") { [weak self] in self?.continueOn(face, to: name, label: label, dpa: dpa) })
            }
        }
        // Without the accounts the menu says why: a hidden choice looks like a missing one.
        if !face.canContinueOn, accounts.count > 1 {
            let why = NSMenuItem(title: face.account == nil ? "Another Claude account: only for Claude Code sessions" : "Another account: not for a background session", action: nil, keyEquivalent: "")
            why.isEnabled = false
            menu.addItem(why)
        }
        let apps = continueApps(face)
        if !apps.isEmpty && !menu.items.isEmpty { menu.addItem(.separator()) }
        for start in apps {
            guard let app = start["app"] as? String else { continue }
            menu.addItem(dpaOnly ? noDpaItem(app) : ActionItem(app) { [weak self] in self?.continueIn(face, start: start) })
        }
        item.submenu = menu
        return item
    }

    /// Asks before Roost starts the other app from this session's handoff brief; a session on an account with a DPA asks
    /// a second time. The server asks the session for a brief first when it has no current one, and waits for it.
    private func continueIn(_ face: Face, start: [String: Any]) {
        guard let app = start["app"] as? String, let via = start["via"] as? String, let id = start["id"] as? String else { return }
        NSApp.activate(ignoringOtherApps: true)
        let ask = NSAlert()
        ask.messageText = "Continue “\(face.title)” in \(app)?"
        ask.informativeText = "Roost starts a new \(app) session in the same folder, with this session's handoff brief as its first prompt. Without a brief from after the last turn, Roost first asks this session to write one, and waits up to a minute and a half for it. This session keeps running."
        ask.addButton(withTitle: "Continue in \(app)")
        ask.addButton(withTitle: "Cancel")
        guard ask.runModal() == .alertFirstButtonReturn else { return }
        var body: [String: Any] = ["via": via, "start": id]
        if face.accountDpa {
            let warn = NSAlert()
            warn.alertStyle = .warning
            warn.messageText = "Send this session's brief out of an account with a DPA?"
            warn.informativeText = "“\(face.title)” runs on \(face.accountLabel ?? "an account") with a DPA (Team or Enterprise). Roost cannot tell which account \(app) uses, so its handoff brief may go to one without. Do this only when it holds no customer data."
            warn.addButton(withTitle: "Cancel")
            warn.addButton(withTitle: "Continue in \(app)")
            guard warn.runModal() == .alertSecondButtonReturn else { return }
            body["confirmDpaDowngrade"] = true
        }
        // The server answers within 90 s: with no brief by then, it says to try again once the session has written it.
        call("api/sessions/\(face.id)/continue-on", body, timeout: 120) { [weak self] root in
            guard let message = root["message"] as? String else { return }
            self?.tell(root["asked"] as? Bool == true ? "Roost asked for a handoff brief" : "\(app) started", message)
        }
    }

    /// Asks for a prompt and types it into the session, as if you typed it there.
    private func askToSend(_ face: Face, path: String) {
        askInDialog(
            "Send to “\(face.title)”",
            "Roost types this into the session and sends it, as if you typed it there. A line break becomes a space.",
            value: "", placeholder: "Prompt", button: "Send"
        ) { [weak self] text in self?.call("\(path)/send", ["text": text]) }
    }

    /// Asks before Roost ends the session; a move from an account with a DPA to one without asks a second time, and says
    /// what moves where. The server refuses a folder that requires a DPA, and says why.
    private func continueOn(_ face: Face, to account: String, label: String, dpa: Bool) {
        guard let from = face.accountLabel else { return }
        NSApp.activate(ignoringOtherApps: true)
        let ask = NSAlert()
        ask.messageText = "Continue “\(face.title)” on \(label)?"
        ask.informativeText = "Roost ends this session on \(from) and resumes the same conversation on \(label), in the same folder. It copies the conversation to \(label); the original stays on \(from). Claude Code can ask once in the session whether to continue it as \(label)."
        ask.addButton(withTitle: "Continue on \(label)")
        ask.addButton(withTitle: "Cancel")
        guard ask.runModal() == .alertFirstButtonReturn else { return }
        var body: [String: Any] = ["account": account]
        if (face.accountDpa || face.accountUnclear) && !dpa {
            let warn = NSAlert()
            warn.alertStyle = .warning
            warn.messageText = "Move this conversation out of an account with a DPA?"
            warn.informativeText = "“\(face.title)” moves from \(from), which \(face.accountDpa ? "has" : "may have") a DPA (Team or Enterprise), to \(label), which has none (Consumer Terms). Its conversation, with the files Claude read in it, is copied to \(label) and sent with \(label)'s login from now on. Do this only when it holds no customer data."
            // Cancel is the default: the move takes a click of its own.
            warn.addButton(withTitle: "Cancel")
            warn.addButton(withTitle: "Move to \(label)")
            guard warn.runModal() == .alertSecondButtonReturn else { return }
            body["confirmDpaDowngrade"] = true
        }
        // Up to 30 s for Claude to stop and 30 s for it to start again on the other account.
        call("api/sessions/\(face.id)/continue-on", body, timeout: 120)
    }

    /// Opens a snoozed or closed session. When its account is at its usage limit, Roost moves it to another login of the same
    /// kind by itself; when only logins of the other kind have room, it asks here.
    private func openParked(_ face: Face) {
        // A move copies the conversation and starts Claude again.
        call("api/sessions/\(face.id)/open", timeout: 120, refused: { [weak self] root in
            guard let limit = root["limit"] as? [String: Any], let accounts = limit["accounts"] as? [[String: Any]] else { return false }
            self?.askWhere(face, from: limit["from"] as? String ?? "Its account", accounts: accounts)
            return true
        })
    }

    /// A closed session opens when it wakes, so waking one asks what opening it asks.
    private func wake(_ face: Face) {
        if face.parked { openParked(face) } else { post("api/sessions/\(face.id)/wake") }
    }

    private func askWhere(_ face: Face, from: String, accounts: [[String: Any]]) {
        NSApp.activate(ignoringOtherApps: true)
        let ask = NSAlert()
        ask.messageText = "\(from) is at its usage limit"
        ask.informativeText = face.accountUnclear
            ? "Roost cannot tell whether \(from) has a DPA, so it does not move “\(face.title)” by itself."
            : accounts.contains { $0["unclear"] as? Bool == true }
            ? "No account that is surely of the same kind (with or without a DPA) can take “\(face.title)” now, so Roost does not move it by itself."
            : "Only an account \(face.accountDpa ? "without" : "with") a DPA can take “\(face.title)” now, so Roost does not move it by itself."
        for account in accounts { ask.addButton(withTitle: "Continue on \(Self.label(of: account))…") }
        ask.addButton(withTitle: "Open on \(from) Anyway")
        ask.addButton(withTitle: "Cancel")
        let choice = ask.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        if accounts.indices.contains(choice), let name = accounts[choice]["name"] as? String {
            continueOn(face, to: name, label: Self.label(of: accounts[choice]), dpa: accounts[choice]["dpa"] as? Bool ?? false)
        } else if choice == accounts.count {
            call("api/sessions/\(face.id)/open", ["stay": true])
        }
    }

    /// Marks the folder "DPA required", or takes the mark off. A folder inside a marked one shows the mark it inherits.
    private func dpaItem(for path: String) -> NSMenuItem {
        let own = dpaFolders.contains { $0.lowercased() == path.lowercased() }
        let item = ActionItem("DPA Required in \((path as NSString).lastPathComponent)") { [weak self] in
            self?.call("api/dpa-folder", ["path": path, "on": !own])
        }
        item.state = own ? .on : requiresDpa(path) ? .mixed : .off
        if !own && requiresDpa(path) { item.action = nil }
        item.toolTip = "Claude starts in this folder, and the folders in it, only on a Team or Enterprise account."
        return item
    }

    /// The accounts, for the rooster's menu: each one's organisation, plan and DPA, Rename… for the default login (~/.claude,
    /// id personal), and Add Account….
    private func accountsMenu() -> NSMenuItem {
        let item = NSMenuItem(title: "Accounts", action: nil, keyEquivalent: "")
        let menu = NSMenu()
        for account in accounts {
            guard account["name"] is String else { continue }
            let org = account["org"] as? String
            let plan = account["plan"] as? String
            let dpa = account["dpa"] as? Bool ?? false
            let note = [org.map { "org \($0)" } ?? "", plan.map { "plan \($0)" } ?? "plan unknown", dpa ? "DPA" : "no DPA"].filter { !$0.isEmpty }.joined(separator: " · ")
            let row = menuItem(Self.label(of: account), note: note) {}
            row.action = nil
            menu.addItem(row)
        }
        menu.addItem(.separator())
        if let mine = accounts.first(where: { $0["name"] as? String == "personal" }) {
            menu.addItem(ActionItem("Rename \(Self.label(of: mine))…") { [weak self] in self?.askDefaultLabel(Self.label(of: mine)) })
        }
        menu.addItem(ActionItem("Add Account…") { [weak self] in self?.askNewAccount() })
        item.submenu = menu
        return item
    }

    /// Asks the label of the default login (~/.claude). Only the strip shows it: the account stays personal to the server.
    private func askDefaultLabel(_ current: String) {
        askInDialog(
            "Rename the default login",
            "The label the tiles and menus show for ~/.claude, such as work. Use lowercase letters, digits and -; personal takes the label off.",
            value: current, placeholder: "Label, such as work", button: "Rename"
        ) { [weak self] label in
            guard label.range(of: "^[a-z0-9][a-z0-9-]{0,63}$", options: .regularExpression) != nil else {
                self?.tell("Roost did not rename it", "A label has lowercase letters, digits and -, such as work.")
                return
            }
            self?.call("api/accounts/default-label", ["label": label])
        }
    }

    /// Asks a name, then opens Terminal with `claude login <name>` (claude-team-proxy). Roost never sees the login itself.
    private func askNewAccount() {
        askInDialog(
            "Add a Claude account",
            "Roost opens Terminal with claude login <name> (claude-team-proxy), which logs in in the browser and keeps the login in ~/.claude-<name>. Use lowercase letters, digits and -.",
            value: "", placeholder: "Name, such as hyre", button: "Open Terminal"
        ) { [weak self] name in
            guard name.range(of: "^[a-z0-9][a-z0-9-]{0,39}$", options: .regularExpression) != nil else {
                self?.tell("Roost did not add that account", "A name has lowercase letters, digits and -, such as hyre.")
                return
            }
            self?.call("api/accounts/login", ["name": name])
        }
    }

    private static func when(_ milliseconds: Double) -> String {
        let date = Date(timeIntervalSince1970: milliseconds / 1000)
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        if Calendar.current.isDateInToday(date) { return "today \(formatter.string(from: date))" }
        if Calendar.current.isDateInYesterday(date) { return "yesterday \(formatter.string(from: date))" }
        formatter.dateFormat = "EEE d MMM"
        return formatter.string(from: date)
    }

    private func chooseLocation(account: String? = nil) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Start Claude Here"
        panel.message = "Choose the folder for the new Claude session."
        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .OK, let url = panel.url { start(in: url.path, account: account) }
    }

    /// Starts Claude in the folder, on the account when given (else personal). A refusal, such as a folder that requires
    /// a DPA, shows its reason.
    private func start(in path: String, account: String? = nil) {
        var body: [String: Any] = ["cwd": path]
        if let account { body["account"] = account }
        call("api/start", body)
    }

    private func screenRect(of view: NSView) -> NSRect {
        view.window?.convertToScreen(view.convert(view.bounds, to: nil)) ?? .zero
    }

    private func askForText(_ text: String, placeholder: String, beside view: NSView, onCommit: @escaping (String) -> Void) {
        editor = TitleEditor(
            text: text, placeholder: placeholder, beside: screenRect(of: view), onCommit: onCommit,
            onClose: { [weak self] in self?.editor = nil })
        editor?.show()
    }

    /// A dialog that says what the text is for; the inline editor suits only renames.
    private func askInDialog(_ title: String, _ info: String, value: String, placeholder: String, button: String, onCommit: @escaping (String) -> Void) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = info
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.stringValue = value
        field.placeholderString = placeholder
        alert.accessoryView = field
        alert.addButton(withTitle: button)
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { onCommit(text) }
    }

    private func askNewCircle() {
        askInDialog(
            "Make a circle",
            "A circle is the people who see the sessions you share with it, such as your team. Roost copies an invite link for you to send them. Did a teammate send you a link? Cancel, and choose Circles › Join Circle… instead.",
            value: "", placeholder: "Circle name, such as Hyre", button: "Make Circle"
        ) { [weak self] name in
            self?.call("api/cloud/circles", ["name": name]) { root in self?.copyInvite(root["link"] as? String, circle: name, watchOnly: false) }
        }
    }

    func buildMenu(for face: Face, beside view: NSView) -> NSMenu {
        if face.remote { return remoteMenu(for: face, beside: view) }
        let menu = NSMenu()
        let path = "api/sessions/\(face.id)"
        // What teammates suggested for this session: send it as if you typed it, or dismiss it.
        for suggestion in face.suggestions {
            let short = suggestion.text.count > 48 ? "\(suggestion.text.prefix(47))…" : suggestion.text
            let item = NSMenuItem(title: "\(suggestion.from) suggests: \(short)", action: nil, keyEquivalent: "")
            let choices = NSMenu()
            choices.addItem(ActionItem("Send to Session") { [weak self] in self?.call("api/suggestions/\(suggestion.id)/send") })
            choices.addItem(ActionItem("Dismiss") { [weak self] in self?.call("api/suggestions/\(suggestion.id)/dismiss") })
            item.submenu = choices
            item.toolTip = suggestion.text
            menu.addItem(item)
        }
        if !face.suggestions.isEmpty { menu.addItem(.separator()) }
        if face.mcp {
            // A tile of the Roost connector has no process to quit: it comes back when the chat or session sets it again.
            menu.addItem(ActionItem("Remove") { [weak self] in self?.call("\(path)/remove") })
        } else {
            // Quit ends the session and removes its tile; closing its Terminal window only snoozes it.
            menu.addItem(ActionItem("Quit") { [weak self] in self?.call("\(path)/quit") })
        }
        let untilReopened = ActionItem("Snooze") { [weak self] in self?.post(path, ["snoozeUntil": Face.untilReopened]) }
        untilReopened.state = (face.snoozeUntil ?? 0) >= Face.untilReopened ? .on : .off
        menu.addItem(untilReopened)
        menu.addItem(snoozeForMenu(face, path: path))
        menu.addItem(.separator())
        menu.addItem(ActionItem("Open") { [weak self] in
            if face.parked { self?.openParked(face) } else { self?.post("\(path)/open") }
        })
        if face.rcUrl != nil {
            menu.addItem(ActionItem("Open in Browser") { [weak self] in self?.call("\(path)/open", ["via": "browser"]) })
        } else if face.rcCanStart {
            // Types /remote-control into the session; the first time, Claude asks to confirm in its window.
            menu.addItem(ActionItem("Turn On Remote Control") { [weak self] in self?.call("\(path)/remote-control") })
        }
        menu.addItem(ActionItem("Rename…") { [weak self, weak view] in
            guard let self, let view else { return }
            self.askForText(face.title, placeholder: "Title", beside: view) { title in
                if title != face.title { self.post(path, ["title": title == face.autoTitle ? "" : title]) }
            }
        })
        if let cwd = face.cwd, face.account != nil, accounts.count > 1 || requiresDpa(cwd) { menu.addItem(dpaItem(for: cwd)) }
        if (face.canContinueOn && accounts.count > 1) || !continueApps(face).isEmpty { menu.addItem(continueOnItem(face)) }
        if face.canSend {
            menu.addItem(ActionItem("Send…") { [weak self] in self?.askToSend(face, path: path) })
            // Types Roost's request into the session; the session posts its brief to Roost, which the tooltip then shows.
            menu.addItem(ActionItem("Write Handoff Brief") { [weak self] in self?.call("\(path)/ask-brief") })
        }
        menu.addItem(.separator())
        if face.status == "needs-me" && face.waitingFor == nil {
            menu.addItem(ActionItem("Mark as Seen") { [weak self] in self?.post("\(path)/seen") })
        }
        if face.status == "snoozed" {
            menu.addItem(ActionItem("Wake") { [weak self] in self?.wake(face) })
        }
        if face.status == "wip" {
            menu.addItem(ActionItem("Not in Progress") { [weak self] in self?.post(path, ["wip": NSNull()]) })
        } else if face.status == "needs-me" || face.status == "quiet" {
            // For work Claude waits on without saying so: the mark ends when the session starts its next turn.
            menu.addItem(ActionItem("Work in Progress (until it continues)") { [weak self] in self?.post(path, ["wip": "marked by you"]) })
        }
        let deadline = NSMenuItem(title: face.deadline == nil ? "Deadline" : "Deadline: \(dueText(face.deadline!))", action: nil, keyEquivalent: "")
        let dates = NSMenu()
        for (title, at) in Self.deadlineChoices() {
            dates.addItem(ActionItem(title) { [weak self] in self?.post(path, ["deadline": at]) })
        }
        dates.addItem(ActionItem("Pick a Date…") { [weak self, weak view] in
            guard let self, let view else { return }
            let start = face.deadline.map { Date(timeIntervalSince1970: $0 / 1000) } ?? Self.deadlineChoices()[0].1.date
            self.dateEditor = DateEditor(date: start, beside: self.screenRect(of: view), onCommit: { date in
                self.post(path, ["deadline": (date.timeIntervalSince1970 * 1000).rounded()])
            }, onClose: { [weak self] in self?.dateEditor = nil })
            self.dateEditor?.show()
        })
        if face.deadline != nil {
            dates.addItem(.separator())
            dates.addItem(ActionItem("Clear Deadline") { [weak self] in self?.post(path, ["deadline": NSNull()]) })
        }
        deadline.submenu = dates
        menu.addItem(deadline)

        if cloud["signedIn"] as? Bool == true, !cloudCircles.isEmpty {
            menu.addItem(.separator())
            menu.addItem(shareMenu(face.share) { [weak self] share in self?.post(path, ["share": share]) })
            if let handTo = handToMenu(face) { menu.addItem(handTo) }
        }

        let move = NSMenuItem(title: "Move to Topic", action: nil, keyEquivalent: "")
        let destinations = NSMenu()
        for topic in topics where topic.id != face.topic && !topic.remote {
            destinations.addItem(ActionItem(topic.name) { [weak self] in self?.post(path, ["topic": topic.id]) })
        }
        if !topics.isEmpty { destinations.addItem(.separator()) }
        destinations.addItem(ActionItem("New Topic…") { [weak self, weak view] in
            guard let self, let view else { return }
            self.askForText("", placeholder: "Topic name", beside: view) { name in
                if !name.isEmpty { self.post("api/topics", ["name": name, "sessionIds": [face.id]]) }
            }
        })
        if face.topic != nil {
            destinations.addItem(ActionItem("Remove from Topic") { [weak self] in self?.post(path, ["topic": NSNull()]) })
        }
        move.submenu = destinations
        menu.addItem(move)
        return menu
    }

    // MARK: Circles

    private var cloudCircles: [[String: Any]] { cloud["circles"] as? [[String: Any]] ?? [] }
    private var mineIds: [String] { (cloud["mine"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String } }

    /// Marks an account as you on another machine, or undoes it. Roost decides this by account, never by name.
    private func mineItem(_ userId: String) -> NSMenuItem {
        let isMine = mineIds.contains(userId)
        let item = ActionItem("This Is Me on Another Machine") { [weak self] in
            guard let self else { return }
            self.call("api/cloud/settings", ["mine": self.mineIds.filter { $0 != userId } + (isMine ? [] : [userId])])
        }
        item.state = isMine ? .on : .off
        return item
    }
    private var myId: String? { (cloud["user"] as? [String: Any])?["id"] as? String }

    /// A teammate's session: watch it, take it over, or suggest a prompt to its owner.
    private func remoteMenu(for face: Face, beside view: NSView) -> NSMenu {
        let menu = NSMenu()
        let path = "api/sessions/\(face.id)"
        let owner = face.owner?.name ?? "the owner"
        // Your own session on another machine: a click opens it in the browser while Remote Control is on there.
        if face.rcUrl != nil {
            menu.addItem(ActionItem("Open in Browser") { [weak self] in self?.call("\(path)/open") })
        } else if let off = face.rcOff {
            let item = NSMenuItem(title: off, action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
        }
        if let person = face.owner, person.mine || person.maybeMine { menu.addItem(mineItem(person.id)) }
        menu.addItem(ActionItem("Watch") { [weak self] in self?.post("\(path)/watch") })
        switch face.takeoverState {
        case "need-repo":
            menu.addItem(ActionItem("Choose Your Clone…") { [weak self] in self?.chooseClone(face) })
            menu.addItem(ActionItem("Cancel Take Over") { [weak self] in self?.call("\(path)/takeover-cancel") })
        case "failed":
            menu.addItem(ActionItem("Take Over Again") { [weak self] in self?.call("\(path)/takeover") })
            menu.addItem(ActionItem("Cancel Take Over") { [weak self] in self?.call("\(path)/takeover-cancel") })
        case "waiting", "restoring":
            menu.addItem(ActionItem("Cancel Take Over") { [weak self] in self?.call("\(path)/takeover-cancel") })
        default:
            if face.canTakeOver, face.handoffState == nil || face.handoffOffered {
                // The owner's Roost stops the session once its turn ends; this Mac resumes it in a worktree of your clone.
                menu.addItem(ActionItem(face.handoffOffered ? "Take Over (\(owner) handed it to you)" : "Take Over") { [weak self] in self?.call("\(path)/takeover") })
            } else if let by = face.handoffBy {
                let busy = NSMenuItem(title: "\(by) is taking it over", action: nil, keyEquivalent: "")
                busy.isEnabled = false
                menu.addItem(busy)
            }
        }
        menu.addItem(ActionItem("Suggest a Prompt…") { [weak self] in
            self?.askInDialog(
                "Suggest a prompt to \(owner)",
                "It shows on \(owner)'s tile, who sends it to the session with one click, or dismisses it.",
                value: "", placeholder: "A prompt for this session", button: "Suggest"
            ) { text in self?.call("\(path)/suggest", ["text": text]) }
        })
        menu.addItem(.separator())
        menu.addItem(ActionItem("Hide") { [weak self] in self?.post("\(path)/hide") })
        return menu
    }

    /// The clone a take-over restores into, when Roost found none with the same remote.
    private func chooseClone(_ face: Face) {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.prompt = "Use This Clone"
        panel.message = face.takeoverError ?? "Choose your clone of this repo."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        call("api/cloud/settings", ["repo": ["path": url.path]])
    }

    /// Which circles see a session or topic: one checkmark per circle.
    private func shareMenu(_ share: [String], set: @escaping ([String]) -> Void) -> NSMenuItem {
        let item = NSMenuItem(title: share.isEmpty ? "Share With" : "Shared With", action: nil, keyEquivalent: "")
        let menu = NSMenu()
        for circle in cloudCircles {
            guard let id = circle["id"] as? String, let name = circle["name"] as? String else { continue }
            let isOn = share.contains(id)
            let toggle = ActionItem(name) { set(isOn ? share.filter { $0 != id } : share + [id]) }
            toggle.state = isOn ? .on : .off
            menu.addItem(toggle)
        }
        item.submenu = menu
        return item
    }

    /// The members who can take over a session in the circles it is shared with.
    private func handToMenu(_ face: Face) -> NSMenuItem? {
        var people: [(id: String, name: String)] = []
        for circle in cloudCircles where face.share.contains(circle["id"] as? String ?? "") {
            for member in circle["members"] as? [[String: Any]] ?? [] {
                guard let id = member["id"] as? String, id != myId, member["permission"] as? String == "takeover",
                    !people.contains(where: { $0.id == id }), let name = member["name"] as? String
                else { continue }
                people.append((id, member["bot"] as? Bool == true ? "\(name) (bot)" : name))
            }
        }
        guard !people.isEmpty else { return nil }
        let item = NSMenuItem(title: "Hand To", action: nil, keyEquivalent: "")
        let menu = NSMenu()
        for person in people {
            menu.addItem(ActionItem(person.name) { [weak self] in self?.call("api/sessions/\(face.id)/handto", ["userId": person.id]) })
        }
        item.submenu = menu
        return item
    }

    private func circlesMenu(beside view: NSView) -> NSMenuItem {
        let item = NSMenuItem(title: "Circles", action: nil, keyEquivalent: "")
        let menu = NSMenu()
        item.submenu = menu
        guard cloud["signedIn"] as? Bool == true else {
            menu.addItem(ActionItem("Sign In…") { [weak self] in
                guard let self else { return }
                self.askInDialog(
                    "Sign in to share sessions with your team",
                    "Roost makes you an account on roostmac.com with only your name: no email, no password. This Mac keeps the key. Your team sees this name on the sessions you share.",
                    value: NSFullUserName(), placeholder: "Your name", button: "Sign In"
                ) { name in
                    self.call("api/cloud/signup", ["name": name]) { _ in self.askNewCircle() }
                }
            })
            return item
        }
        let user = cloud["user"] as? [String: Any]
        let signedIn = NSMenuItem(title: "Signed in as \(user?["name"] as? String ?? "you")", action: nil, keyEquivalent: "")
        signedIn.isEnabled = false
        menu.addItem(signedIn)
        if let error = cloud["error"] as? String {
            let problem = NSMenuItem(title: "Not synced: \(error)", action: nil, keyEquivalent: "")
            problem.isEnabled = false
            menu.addItem(problem)
        }
        menu.addItem(.separator())
        for circle in cloudCircles {
            guard let id = circle["id"] as? String, let name = circle["name"] as? String else { continue }
            let entry = NSMenuItem(title: name, action: nil, keyEquivalent: "")
            entry.submenu = circleMenu(id: id, name: name, admin: circle["role"] as? String == "admin", members: circle["members"] as? [[String: Any]] ?? [], billing: circle["billing"] as? [String: Any], transcripts: circle["transcripts"] as? Bool ?? true)
            menu.addItem(entry)
        }
        if !cloudCircles.isEmpty { menu.addItem(.separator()) }
        menu.addItem(ActionItem("Share My Strip…") { [weak self] in
            self?.call("api/cloud/share-strip") { root in
                guard let link = root["link"] as? String else { return }
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(link, forType: .string)
                self?.tell("Link to your strip copied", "Whoever opens this link sees your sessions in the browser: titles, status, goals and notes. No conversations and no code, and key-shaped secrets are hidden. It is free while only you share there. The link works for 7 days; remove a viewer under Circles › your strip › Members.")
            }
        })
        menu.addItem(ActionItem("New Circle…") { [weak self] in self?.askNewCircle() })
        menu.addItem(ActionItem("Join Circle…") { [weak self] in
            guard let self else { return }
            let pasted = NSPasteboard.general.string(forType: .string) ?? ""
            self.askInDialog(
                "Join a circle",
                "Paste the invite link a teammate sent you. You then see the sessions they share with the circle.",
                value: pasted.contains("/join#") ? pasted : "", placeholder: "https://roostmac.com/join#…", button: "Join"
            ) { link in self.call("api/cloud/join", ["link": link]) }
        })
        let accept = ActionItem("Take Sessions Handed to Me at Once") { [weak self] in
            self?.call("api/cloud/settings", ["autoAccept": !(self?.cloud["autoAccept"] as? Bool ?? false)])
        }
        accept.state = cloud["autoAccept"] as? Bool == true ? .on : .off
        menu.addItem(accept)
        menu.addItem(.separator())
        // The Roost connector: chats and cloud sessions on claude.ai set their own tiles.
        menu.addItem(ActionItem("Connect Claude.ai…") { [weak self] in
            let url = self?.cloud["connector"] as? String ?? "https://roostmac.com/mcp"
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(url, forType: .string)
            self?.tell("Connector URL copied", "In claude.ai, open Settings › Connectors, add a custom connector named Roost, and paste \(url). Claude then opens a page here in Roost: check it and click Approve. Chats and cloud sessions then set their own tiles on this strip.")
        })
        if cloud["mcp"] as? Bool == true {
            menu.addItem(ActionItem("Disconnect Claude.ai") { [weak self] in self?.call("api/cloud/mcp/disconnect") })
        }
        return item
    }

    private func circleMenu(id: String, name: String, admin: Bool, members: [[String: Any]], billing: [String: Any]?, transcripts: Bool) -> NSMenu {
        let menu = NSMenu()
        if let billing, billing["enabled"] as? Bool == true {
            let status = billing["status"] as? String ?? "trial"
            let label: String
            switch status {
            case "active": label = "Roost Team, paid " + (billing["interval"] as? String == "year" ? "yearly" : "monthly")
            case "locked": label = "The trial has ended: nothing is shared until an admin subscribes"
            case "free": label = "Free while one person shares sessions here"
            default:
                let ends = (billing["trialEndsAt"] as? Double ?? 0) / 1000
                let days = max(0, Int(ceil((ends - Date().timeIntervalSince1970) / 86_400)))
                label = "Free trial: \(days) day\(days == 1 ? "" : "s") left"
            }
            let info = NSMenuItem(title: label, action: nil, keyEquivalent: "")
            info.isEnabled = false
            menu.addItem(info)
            if admin && status == "active" {
                menu.addItem(ActionItem("Manage Plan…") { [weak self] in self?.openPlan(circle: id, page: "portal") })
            } else if admin && status != "free" {
                menu.addItem(ActionItem("Subscribe Monthly ($20 per Member)…") { [weak self] in self?.openPlan(circle: id, page: "checkout", interval: "month") })
                menu.addItem(ActionItem("Subscribe Yearly ($16 per Member a Month)…") { [weak self] in self?.openPlan(circle: id, page: "checkout", interval: "year") })
            }
            menu.addItem(.separator())
        }
        menu.addItem(ActionItem("Copy Invite Link") { [weak self] in
            self?.call("api/cloud/circles/\(id)/invite", ["permission": "takeover"]) { root in self?.copyInvite(root["link"] as? String, circle: name, watchOnly: false) }
        })
        menu.addItem(ActionItem("Copy Watch-Only Invite Link") { [weak self] in
            self?.call("api/cloud/circles/\(id)/invite", ["permission": "watch"]) { root in self?.copyInvite(root["link"] as? String, circle: name, watchOnly: true) }
        })
        menu.addItem(ActionItem("Share New Sessions in a Folder…") { [weak self] in self?.chooseSharedFolder(circle: id, name: name) })
        let watch = ActionItem("Share Conversations of My Sessions") { [weak self] in self?.call("api/cloud/circles/\(id)/transcripts", ["on": !transcripts]) }
        watch.state = transcripts ? .on : .off
        menu.addItem(watch)
        menu.addItem(.separator())
        let header = NSMenuItem(title: "Members", action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)
        for member in members {
            guard let memberId = member["id"] as? String, let memberName = member["name"] as? String else { continue }
            let canTakeOver = member["permission"] as? String == "takeover"
            var title = memberName + (member["bot"] as? Bool == true ? " (bot)" : "")
            if member["role"] as? String == "admin" { title += " · admin" }
            if !canTakeOver { title += " · watches" }
            if member["online"] as? Bool != true { title += " · offline" }
            let row = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            if memberId != myId {
                let choices = NSMenu()
                choices.addItem(mineItem(memberId))
                if admin {
                    let toggle = ActionItem("Can Take Over") { [weak self] in
                        self?.call("api/cloud/circles/\(id)/members/\(memberId)", ["permission": canTakeOver ? "watch" : "takeover"])
                    }
                    toggle.state = canTakeOver ? .on : .off
                    choices.addItem(toggle)
                    choices.addItem(ActionItem("Remove from \(name)") { [weak self] in self?.call("api/cloud/circles/\(id)/members/\(memberId)/remove") })
                }
                row.submenu = choices
            } else {
                row.isEnabled = false
            }
            menu.addItem(row)
        }
        menu.addItem(.separator())
        menu.addItem(ActionItem("Leave \(name)…") { [weak self] in
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.messageText = "Leave \(name)?"
            alert.informativeText = "Its sessions leave your strip, and yours leave theirs. You need a new invite link to come back."
            alert.addButton(withTitle: "Leave")
            alert.addButton(withTitle: "Cancel")
            if alert.runModal() == .alertFirstButtonReturn { self?.call("api/cloud/circles/\(id)/leave") }
        })
        return menu
    }

    /// Stripe's checkout or its customer portal, in the browser.
    private func openPlan(circle: String, page: String, interval: String = "month") {
        call("api/cloud/circles/\(circle)/\(page)", ["interval": interval]) { root in
            if let link = root["url"] as? String, let url = URL(string: link) { NSWorkspace.shared.open(url) }
        }
    }

    private func showMenu() -> NSMenuItem {
        let item = NSMenuItem(title: "Show", action: nil, keyEquivalent: "")
        let menu = NSMenu()
        for (view, title) in [("all", "Everything"), ("mine-waiting", "Mine and What Waits on Me"), ("mine", "Mine Only")] {
            let choice = ActionItem(title) { [weak self] in self?.call("api/cloud/settings", ["view": view]) }
            choice.state = (cloud["view"] as? String ?? "all") == view ? .on : .off
            menu.addItem(choice)
        }
        if let hidden = cloud["hidden"] as? Int, hidden > 0 {
            menu.addItem(.separator())
            menu.addItem(ActionItem("Show \(hidden) Hidden Session\(hidden == 1 ? "" : "s") Again") { [weak self] in self?.call("api/cloud/settings", ["unhide": true]) })
        }
        item.submenu = menu
        return item
    }

    /// New sessions under the folder share with the circle; the sessions there now keep what they had.
    private func chooseSharedFolder(circle id: String, name: String) {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.prompt = "Share with \(name)"
        panel.message = "New Claude sessions in this folder, and the folders inside it, share with \(name)."
        guard panel.runModal() == .OK, let path = panel.url?.path else { return }
        let rules = cloud["rules"] as? [[String: Any]] ?? []
        let existing = rules.first { $0["prefix"] as? String == path }?["circles"] as? [String] ?? []
        call("api/cloud/folder-rule", ["prefix": path, "circles": Array(Set(existing + [id]))])
    }

    private func copyInvite(_ link: String?, circle: String, watchOnly: Bool) {
        guard let link else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(link, forType: .string)
        tell("Invite link copied", "Anyone with this link can join \(circle) and \(watchOnly ? "watch its sessions" : "take over its sessions"). It holds the circle's key, so send it in a private message. It works for 7 days.")
    }

    private func tell(_ title: String, _ text: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.runModal()
    }

    /// Like post, and says what went wrong: a take-over or a circle change can fail for reasons the user can fix.
    private func call(_ path: String, _ body: [String: Any] = [:], timeout: TimeInterval = 60, refused: (([String: Any]) -> Bool)? = nil, done: @escaping ([String: Any]) -> Void = { _ in }) {
        var request = URLRequest(url: serverURL.appendingPathComponent(path), timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            let root = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            let ok = ((response as? HTTPURLResponse)?.statusCode ?? 500) < 400
            DispatchQueue.main.async {
                self?.appliesNextPoll = true
                self?.pollFaces()
                // `refused` answers true when it told the user itself.
                if ok { done(root) } else if refused?(root) != true { self?.tell("Roost could not do that", root["error"] as? String ?? "The Roost server did not answer.") }
            }
        }.resume()
    }

    /// Snooze, on top of the menu, snoozes until the session is opened again; this submenu holds the snoozes that end by themselves.
    private func snoozeForMenu(_ face: Face, path: String) -> NSMenuItem {
        let snooze = NSMenuItem(title: "Snooze For", action: nil, keyEquivalent: "")
        let choices = NSMenu()
        for (title, until) in Self.snoozeChoices() where until < Face.untilReopened {
            choices.addItem(ActionItem(title) { [weak self] in self?.post(path, ["snoozeUntil": until]) })
        }
        choices.addItem(.separator())
        let header = NSMenuItem(title: "Every Week", action: nil, keyEquivalent: "")
        header.isEnabled = false
        choices.addItem(header)
        for (rule, title, _) in Face.snoozeRuleTitles {
            let isOn = face.snoozeRules.contains(rule)
            let toggle = ActionItem(title) { [weak self] in
                let rules = isOn ? face.snoozeRules.filter { $0 != rule } : face.snoozeRules + [rule]
                self?.post(path, ["snoozeRules": rules])
            }
            toggle.state = isOn ? .on : .off
            choices.addItem(toggle)
        }
        snooze.submenu = choices
        return snooze
    }

    func buildMenu(for topic: Topic, beside view: NSView) -> NSMenu {
        let menu = NSMenu()
        let path = "api/topics/\(topic.id)"
        menu.addItem(ActionItem(topic.collapsed ? "Expand" : "Collapse") { [weak self] in
            self?.setCollapsed(topic.id, !topic.collapsed)
        })
        // A teammate's topic: its name and sessions are theirs.
        if topic.remote { return menu }
        if cloud["signedIn"] as? Bool == true, !cloudCircles.isEmpty {
            menu.addItem(shareMenu(topic.share) { [weak self] share in self?.post(path, ["share": share]) })
        }
        menu.addItem(ActionItem("Rename…") { [weak self, weak view] in
            guard let self, let view else { return }
            self.askForText(topic.name, placeholder: "Topic name", beside: view) { name in
                if !name.isEmpty && name != topic.name { self.post(path, ["name": name]) }
            }
        })
        let members = faces.filter { $0.topic == topic.id }
        if members.contains(where: { $0.status == "snoozed" }) {
            menu.addItem(ActionItem("Wake All") { [weak self] in self?.post("\(path)/wake") })
        }
        let snooze = NSMenuItem(title: "Snooze All", action: nil, keyEquivalent: "")
        let choices = NSMenu()
        for (title, until) in Self.snoozeChoices() {
            choices.addItem(ActionItem(title) { [weak self] in self?.post("\(path)/snooze", ["snoozeUntil": until]) })
        }
        snooze.submenu = choices
        menu.addItem(snooze)
        menu.addItem(.separator())
        menu.addItem(ActionItem("Delete Topic") { [weak self] in self?.post("\(path)/delete") })
        return menu
    }

    private func showMenu(for face: Face, _ event: NSEvent, _ view: NSView) {
        NSMenu.popUpContextMenu(buildMenu(for: face, beside: view), with: event, for: view)
    }

    private func showMenu(for topic: Topic, _ event: NSEvent, _ view: NSView) {
        NSMenu.popUpContextMenu(buildMenu(for: topic, beside: view), with: event, for: view)
    }

    /// 18:00 today (while it is still ahead), tomorrow, this Friday, next Monday and next Friday.
    private static func deadlineChoices() -> [(String, Double)] {
        let now = Date()
        let calendar = Calendar.current
        func evening(_ day: Date) -> Date { calendar.date(bySettingHour: 18, minute: 0, second: 0, of: day) ?? day }
        func next(_ weekday: Int, after day: Date) -> Date {
            calendar.nextDate(after: day, matching: DateComponents(weekday: weekday), matchingPolicy: .nextTime) ?? day
        }
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: now) ?? now
        let friday = next(6, after: calendar.startOfDay(for: now).addingTimeInterval(-1))
        let monday = next(2, after: now)
        var days: [Date] = []
        if evening(now) > now { days.append(evening(now)) }
        days.append(evening(tomorrow))
        days.append(evening(friday))
        days.append(evening(monday))
        days.append(evening(next(6, after: monday)))
        var seen = Set<Date>()
        return days.filter { $0 > now && seen.insert($0).inserted }.sorted().map { (dueText($0.timeIntervalSince1970 * 1000), $0.timeIntervalSince1970 * 1000) }
    }

    private static func snoozeChoices() -> [(String, Double)] {
        let now = Date()
        var tomorrow = Calendar.current.date(byAdding: .day, value: 1, to: now) ?? now
        tomorrow = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
        let calendar = Calendar.current
        // Weekday 7 is Saturday and 2 is Monday. On a weekend, the next choice is Monday instead.
        let isWeekend = calendar.isDateInWeekend(now)
        let next = calendar.nextDate(after: now, matching: DateComponents(hour: 9, minute: 0, weekday: isWeekend ? 2 : 7), matchingPolicy: .nextTime) ?? now
        func later(_ component: Calendar.Component, _ value: Int) -> Double {
            (calendar.date(byAdding: component, value: value, to: now) ?? now).timeIntervalSince1970 * 1000
        }
        return [
            ("1 Hour", (now.timeIntervalSince1970 + 3600) * 1000),
            ("3 Hours", (now.timeIntervalSince1970 + 3 * 3600) * 1000),
            ("Tomorrow 9:00", tomorrow.timeIntervalSince1970 * 1000),
            (isWeekend ? "Until Monday 9:00" : "Until the Weekend (Sat 9:00)", next.timeIntervalSince1970 * 1000),
            ("For 2 Days", later(.day, 2)),
            ("For 3 Days", later(.day, 3)),
            ("For 4 Days", later(.day, 4)),
            ("For 1 Week", later(.day, 7)),
            ("For 2 Weeks", later(.day, 14)),
            ("For 1 Month", later(.month, 1)),
            ("Until I Reopen", Face.untilReopened),
        ]
    }

    // MARK: Server

    private func startServerIfNeeded() {
        ping { [weak self] isUp in
            guard let self else { return }
            if !isUp { self.spawnServer() }
            self.connectWhenUp()
        }
    }

    private func ping(_ done: @escaping (Bool) -> Void) {
        URLSession.shared.dataTask(with: serverURL.appendingPathComponent("api/health")) { _, response, _ in
            let isUp = (response as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { done(isUp) }
        }.resume()
    }

    /// Node and the server: a build from a clone names them in Info.plist; the downloaded app carries both inside.
    private func serverPaths() -> (node: String, root: String)? {
        let info = Bundle.main.infoDictionary ?? [:]
        if let node = info["RoostNode"] as? String, let root = info["RoostRoot"] as? String { return (node, root) }
        guard let resources = Bundle.main.resourceURL else { return nil }
        return (resources.appendingPathComponent("node/bin/node").path, resources.appendingPathComponent("server").path)
    }

    private func spawnServer() {
        guard let (node, root) = serverPaths() else { return }
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".roost")
        try? FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        let log = home.appendingPathComponent("server.log")
        if !FileManager.default.fileExists(atPath: log.path) { FileManager.default.createFile(atPath: log.path, contents: nil) }

        let server = Process()
        server.executableURL = URL(fileURLWithPath: node)
        server.arguments = ["\(root)/src/server.js"]
        // The flags a session from the + tile starts with, for example --dangerously-skip-permissions. None by default.
        if let flags = UserDefaults.standard.string(forKey: "claudeArgs") {
            server.environment = ProcessInfo.processInfo.environment.merging(["ROOST_CLAUDE_ARGS": flags]) { $1 }
        }
        if let handle = try? FileHandle(forWritingTo: log) {
            handle.seekToEndOfFile()
            server.standardOutput = handle
            server.standardError = handle
        }
        try? server.run()
    }

    private func connectWhenUp() {
        ping { [weak self] isUp in
            guard let self else { return }
            if isUp {
                self.pollFaces()
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.offerClaudeSetup() }
                // A strip nobody touches gets no events, so AppKit never empties its autorelease pool: each tick empties its own.
                Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
                    autoreleasepool {
                        self?.pollFaces()
                        self?.hideOverFullscreen()
                    }
                }
                NSWorkspace.shared.notificationCenter.addObserver(
                    forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
                ) { [weak self] _ in self?.hideOverFullscreen() }
                // Switching apps moves the border between full and faint; ask at once instead of at the next poll.
                NSWorkspace.shared.notificationCenter.addObserver(
                    forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
                ) { [weak self] _ in self?.pollFaces(fresh: true) }
                self.waitForFlash()
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.connectWhenUp() }
            }
        }
    }

    private func pollFaces(fresh: Bool = false) {
        let appearance = URLQueryItem(name: "appearance", value: NSApp.effectiveAppearance.isDark ? "dark" : "light")
        let url = serverURL.appendingPathComponent("api/sessions").appending(queryItems: fresh ? [appearance, URLQueryItem(name: "fresh", value: "1")] : [appearance])
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let data, let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                let sessions = root["sessions"] as? [[String: Any]]
            else { return }
            let accounts = root["accounts"] as? [[String: Any]] ?? []
            let dpaFolders = root["dpaFolders"] as? [String] ?? []
            let faces = sessions.compactMap(Face.init).map { face -> Face in
                var face = face
                face.showsAccount = accounts.count > 1
                return face
            }
            let topics = (root["topics"] as? [[String: Any]] ?? []).compactMap(Topic.init)
            let terminalFailed = root["terminalFailed"] as? Bool ?? false
            let cloud = root["cloud"] as? [String: Any] ?? [:]
            let starts = root["starts"] as? [[String: Any]] ?? []
            DispatchQueue.main.async { autoreleasepool { self?.cloud = cloud; self?.starts = starts; self?.accounts = accounts; self?.dpaFolders = dpaFolders; self?.show(faces: faces, topics: topics, terminalFailed: terminalFailed) } }
        }.resume()
    }

    private func withFront(_ id: String, in faces: [Face]) -> [Face] {
        faces.map { face in
            var face = face
            face.front = face.id == id ? "active" : nil
            return face
        }
    }

    /// Moves the border at the click, before Terminal has brought the tab forward.
    private func showFront(_ id: String) {
        clickedFront = (id, Date().addingTimeInterval(2))
        faces = withFront(id, in: faces)
        signature = currentSignature(faces: faces, topics: topics)
        layoutStrips()
    }

    private func currentSignature(faces: [Face], topics: [Topic]) -> String {
        (faces.map(\.signature) + topics.map(\.signature)).joined(separator: ",")
    }

    private func show(faces: [Face], topics: [Topic], terminalFailed: Bool) {
        var faces = faces
        if let clicked = clickedFront {
            if Date() < clicked.until, faces.first(where: { $0.front != nil })?.id != clicked.id {
                faces = withFront(clicked.id, in: faces)
            } else {
                clickedFront = nil
            }
        }
        self.terminalFailed = terminalFailed
        // The time counters change on every poll, so tooltips read them here instead of rebuilding the strip.
        latest = Dictionary(faces.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let next = currentSignature(faces: faces, topics: topics)
        // Background changes wait for the cursor to leave. The user's own action does not.
        let isBusy = StripItemView.isMovingStrip || strips.contains { ($0.contentView as? StripView)?.isBusy == true }
        if next == signature || (isBusy && !appliesNextPoll) { return }
        appliesNextPoll = false
        signature = next
        self.faces = faces
        self.topics = topics
        layoutStrips()
    }

    private func post(_ path: String, _ body: [String: Any] = [:]) {
        var request = URLRequest(url: serverURL.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: request) { [weak self] _, _, _ in
            DispatchQueue.main.async {
                self?.appliesNextPoll = true
                self?.pollFaces()
            }
        }.resume()
    }

    /// The server answers this request when any client opens a session.
    private func waitForFlash() {
        URLSession.shared.dataTask(with: serverURL.appendingPathComponent("api/flash")) { [weak self] data, _, error in
            let root = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let bounds = root?["bounds"] as? [CGFloat]
            DispatchQueue.main.asyncAfter(deadline: .now() + (error == nil ? 0 : 1)) {
                if let bounds { self?.flash(terminalBounds: bounds) }
                self?.waitForFlash()
            }
        }.resume()
    }

    /// Terminal reports left, top, right, bottom with y growing down from the primary screen's top.
    private func flash(terminalBounds b: [CGFloat]) {
        guard b.count == 4, let primary = NSScreen.screens.first else { return }
        let frame = NSRect(x: b[0], y: primary.frame.height - b[3], width: b[2] - b[0], height: b[3] - b[1]).insetBy(dx: -6, dy: -6)
        let panel = makeOverlayPanel(frame: frame)
        panel.ignoresMouseEvents = true
        panel.contentView = FlashView(frame: NSRect(origin: .zero, size: frame.size))
        panel.orderFrontRegardless()
        flashes.append(panel)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = 0.9
                panel.animator().alphaValue = 0
            }, completionHandler: {
                panel.close()
                self?.flashes.removeAll { $0 === panel }
            })
        }
    }
}

if CommandLine.arguments.count == 4, CommandLine.arguments[1] == "--render-icon", let pixels = Int(CommandLine.arguments[2]) {
    try renderIcon(pixels: pixels, to: CommandLine.arguments[3])
    exit(0)
}

// Draws one tile from the JSON of a session, as the strip shows it, for screenshots and checks.
if CommandLine.arguments.count == 5, CommandLine.arguments[1] == "--render-tile", let pixels = Int(CommandLine.arguments[2]),
    let data = FileManager.default.contents(atPath: CommandLine.arguments[3]),
    let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let face = Face(json)
{
    let view = FaceView(frame: NSRect(x: 0, y: 0, width: pixels, height: pixels), face: face)
    view.appearance = NSAppearance(named: .darkAqua)
    guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { exit(1) }
    view.cacheDisplay(in: view.bounds, to: bitmap)
    try bitmap.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: CommandLine.arguments[4]))
    exit(0)
}

let delegate = AppDelegate()
NSApplication.shared.delegate = delegate
NSApp.setActivationPolicy(.regular)
NSApp.run()
