import Foundation

struct APIError: LocalizedError {
    var status: Int
    var message: String
    var errorDescription: String? { status > 0 ? "\(message) (\(status))" : message }
}

/// HTTP client for one Fleet web server. Every `/api/hosts/:host/…` route is proxied by that
/// server to the host that runs the session, so the app only ever talks to one origin.
struct FleetClient {
    var baseURL: URL
    var token: String?

    private static let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 30
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()

    private func url(_ path: String, query: [String: String] = [:]) -> URL {
        var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        comps.path = (comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path) + path
        if !query.isEmpty { comps.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        return comps.url!
    }

    private func request(_ method: String, _ path: String, query: [String: String] = [:],
                         body: Data? = nil, contentType: String? = nil, timeout: TimeInterval? = nil) -> URLRequest {
        var r = URLRequest(url: url(path, query: query))
        r.httpMethod = method
        r.httpBody = body
        if let contentType { r.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        if let token, !token.isEmpty { r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let timeout { r.timeoutInterval = timeout }
        return r
    }

    private func send(_ r: URLRequest) async throws -> Data {
        let (data, resp) = try await Self.session.data(for: r)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let msg = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error"] as? String
                ?? (status == 401 ? "Sign-in required: set the server token" : HTTPURLResponse.localizedString(forStatusCode: status))
            throw APIError(status: status, message: msg)
        }
        return data
    }

    func get<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        try JSONDecoder().decode(T.self, from: try await send(request("GET", path, query: query)))
    }

    @discardableResult
    func post(_ path: String, json: [String: Any]) async throws -> Data {
        let body = try JSONSerialization.data(withJSONObject: json)
        return try await send(request("POST", path, body: body, contentType: "application/json"))
    }

    func postJSON<T: Decodable>(_ path: String, json: [String: Any]) async throws -> T {
        try JSONDecoder().decode(T.self, from: try await post(path, json: json))
    }

    // MARK: Endpoints

    func health() async throws -> [String: AnyDecodable] { try await get("/api/health") }
    func settings() async throws -> SettingsResponse { try await get("/api/settings") }
    func fleet() async throws -> FleetResponse { try await get("/api/fleet") }

    private func sessionPath(_ s: Session, _ rest: String) -> String {
        "/api/hosts/\(s.host.pathEscaped)/sessions/\(s.session_id.pathEscaped)/\(rest)"
    }

    func messages(_ s: Session, limit: Int) async throws -> MessagesResponse {
        try await messages(host: s.host, id: s.session_id, limit: limit)
    }

    func messages(host: String, id: String, limit: Int) async throws -> MessagesResponse {
        try await get("/api/hosts/\(host.pathEscaped)/sessions/\(id.pathEscaped)/messages", query: ["limit": String(limit)])
    }

    func send(_ s: Session, text: String) async throws {
        try await post(sessionPath(s, "send"), json: ["text": text])
    }

    func queue(_ s: Session, text: String) async throws {
        try await post(sessionPath(s, "queue"), json: ["text": text])
    }

    func key(_ s: Session, _ key: String) async throws {
        try await post(sessionPath(s, "keys"), json: ["key": key])
    }

    func answer(_ s: Session, toolUseId: String, answers: [[String: Any]]) async throws {
        try await post(sessionPath(s, "answer"), json: ["toolUseId": toolUseId, "answers": answers])
    }

    func fileStat(_ s: Session, paths: [String]) async throws -> FileStatResponse {
        let body = try JSONSerialization.data(withJSONObject: ["paths": paths])
        return try JSONDecoder().decode(FileStatResponse.self,
                                        from: try await send(request("POST", sessionPath(s, "files/stat"), body: body, contentType: "application/json")))
    }

    /// The file's bytes as served by the session's host (`…/files/raw?path=`).
    func fileRaw(_ s: Session, path: String) async throws -> Data {
        try await send(request("GET", sessionPath(s, "files/raw"), query: ["path": path], timeout: 60))
    }

    func brief(_ s: Session) async throws -> Brief { try await get(sessionPath(s, "brief")) }

    // MARK: New session

    func harnesses(host: String) async throws -> HarnessesResponse { try await get("/api/hosts/\(host.pathEscaped)/harnesses") }

    func spawn(host: String, body: [String: Any]) async throws -> SpawnResponse {
        try await postJSON("/api/hosts/\(host.pathEscaped)/spawn", json: body)
    }
    /// A sibling of `sessionId` in its stack (the stack is created around it when it has none).
    func spawnSibling(host: String, sessionId: String, body: [String: Any]) async throws -> StackSpawnResponse {
        try await postJSON("/api/hosts/\(host.pathEscaped)/sessions/\(sessionId.pathEscaped)/stack/spawn", json: body)
    }
    /// A new session in an existing stack (the stack's home host).
    func spawnInStack(host: String, stackId: String, body: [String: Any]) async throws -> StackSpawnResponse {
        try await postJSON("/api/hosts/\(host.pathEscaped)/stacks/\(stackId.pathEscaped)/spawn", json: body)
    }
    func usageCheck(host: String, harness: String, model: String) async throws -> UsageCheck {
        var q = ["harness": harness]
        if !model.isEmpty { q["model"] = model }
        return try await get("/api/hosts/\(host.pathEscaped)/usage/check", query: q)
    }

    struct ActionResponse: Decodable { var name: String?; var title: String?; var terminal: String? }
    /// Close: ends the agent and its terminal; listed under Closed as "by you".
    func kill(_ s: Session) async throws -> ActionResponse {
        try JSONDecoder().decode(ActionResponse.self, from: try await post(sessionPath(s, "kill"), json: ["reason": "closed"]))
    }
    /// Pause: the same, but kept under Paused to resume.
    func sleep(_ s: Session) async throws -> ActionResponse {
        try JSONDecoder().decode(ActionResponse.self, from: try await post(sessionPath(s, "sleep"), json: ["reason": "paused"]))
    }
    /// Opened: its replies so far are seen (the mark lives on the session's host).
    func markRead(_ s: Session) async throws -> ReadResponse {
        try JSONDecoder().decode(ReadResponse.self, from: try await post(sessionPath(s, "read"), json: [:]))
    }
    /// Snooze until `until` (epoch ms), or clear it.
    func snooze(_ s: Session, until: Double?) async throws {
        _ = try await post(sessionPath(s, "snooze"), json: until.map { ["until": Int($0)] } ?? ["clear": true])
    }
    /// A fresh model-picked name.
    func regenerateName(_ s: Session) async throws -> ActionResponse {
        try JSONDecoder().decode(ActionResponse.self, from: try await post(sessionPath(s, "autoname"), json: [:]))
    }

    /// Raw bytes, stored on the session's host; the returned absolute path goes into the message.
    func upload(host: String, name: String, data: Data, mime: String) async throws -> UploadResponse {
        let r = request("POST", "/api/hosts/\(host.pathEscaped)/uploads", query: ["name": name],
                        body: data, contentType: mime, timeout: 120)
        return try JSONDecoder().decode(UploadResponse.self, from: try await send(r))
    }

    func transcribe(audio: Data, mime: String, hint: String, ms: Int) async throws -> TranscribeResponse {
        let r = request("POST", "/api/transcribe", query: ["hint": String(hint.prefix(400)), "ms": String(ms)],
                        body: audio, contentType: mime, timeout: 90)
        return try JSONDecoder().decode(TranscribeResponse.self, from: try await send(r))
    }

    func speak(_ text: String) async throws -> Data {
        let body = try JSONSerialization.data(withJSONObject: ["text": text])
        return try await send(request("POST", "/api/speak", body: body, contentType: "application/json", timeout: 60))
    }

    func voiceLog(_ event: String, _ fields: [String: Any] = [:]) {
        var json = fields
        json["event"] = event
        json["label"] = "ios"
        Task { _ = try? await post("/api/voice-log", json: json) }
    }

    // MARK: Live voice (§live.routes: always this server, like the memo routes)

    private func livePath(_ rec: String, _ action: String) -> String { "/api/live/\(rec.pathEscaped)/\(action)" }
    /// Make `rec` a Live of the session: the server queues the Live brief.
    func liveStart(rec: String, session: MeetingSession) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["host": session.host, "id": session.id])
        _ = try await send(request("POST", livePath(rec, "start"), body: body, contentType: "application/json", timeout: 60))
    }
    func liveHold(rec: String, hold: Bool) async throws { try await post(livePath(rec, "hold"), json: ["hold": hold]) }
    func liveBeat(rec: String) async throws { try await post(livePath(rec, "beat"), json: [:]) }
    func liveEnd(rec: String) async throws { try await post(livePath(rec, "end"), json: [:]) }

    // MARK: Meetings (memo recordings: always this server, like /api/transcribe)

    /// One segment of a recording; answers once it is stored and transcribed.
    func putMemoSegment(rec: String, n: Int, audio: Data, at: Int?, end: Int? = nil, silent: Bool = false) async throws {
        var query: [String: String] = [:]
        if let at { query["at"] = String(at) }
        if let end { query["end"] = String(end) }
        if silent { query["silent"] = "1" }
        let r = request("PUT", "/api/memos/recordings/\(rec.pathEscaped)/segments/\(n)", query: query,
                        body: audio, contentType: "audio/mp4", timeout: 120)
        _ = try await send(r)
    }
    /// Make the recording a meeting of a session (it gets the brief and the transcript so far).
    func linkMeeting(rec: String, session: MeetingSession) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["host": session.host, "id": session.id])
        _ = try await send(request("PUT", "/api/memos/recordings/\(rec.pathEscaped)/session", body: body, contentType: "application/json", timeout: 60))
    }
    /// Ask the session to answer now; no `text` is an Answer (what was said, no question).
    func askMeeting(rec: String, segment: Int, text: String? = nil) async throws {
        var body: [String: Any] = ["segment": segment]
        if let text { body["text"] = text }
        try await post("/api/memos/recordings/\(rec.pathEscaped)/ask", json: body)
    }
    func finishMemo(rec: String, body: [String: Any]) async throws {
        let r = request("POST", "/api/memos/recordings/\(rec.pathEscaped)/finish", body: try JSONSerialization.data(withJSONObject: body),
                        contentType: "application/json", timeout: 120)
        _ = try await send(r)
    }

    // MARK: Paused and Closed

    func dormant(host: String) async throws -> DormantResponse { try await get("/api/hosts/\(host.pathEscaped)/dormant") }
    /// Resume one entry (`closed`: from the recently closed list). Starts agents.
    func restore(host: String, target: String, closed: Bool) async throws -> RestoreResponse {
        var body: [String: Any] = ["target": target]
        if closed { body["closed"] = true }
        let r = request("POST", "/api/hosts/\(host.pathEscaped)/dormant/restore", body: try JSONSerialization.data(withJSONObject: body),
                        contentType: "application/json", timeout: 90)
        return try JSONDecoder().decode(RestoreResponse.self, from: try await send(r))
    }
    func forget(host: String, target: String, closed: Bool) async throws {
        var body: [String: Any] = ["target": target]
        if closed { body["closed"] = true }
        try await post("/api/hosts/\(host.pathEscaped)/dormant/forget", json: body)
    }
    /// Peek: a paused or closed session's conversation from its transcript (nothing is resumed).
    func dormantMessages(host: String, session: String, limit: Int) async throws -> DormantMessagesResponse {
        try await get("/api/hosts/\(host.pathEscaped)/dormant/messages", query: ["session": session, "limit": String(limit)])
    }

    func bridge(_ name: String) async throws -> BridgeResponse { try await get("/api/\(name)") }
}

extension String {
    var pathEscaped: String { addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? self }
}

/// Decodes any JSON value; used where only a reachability check matters.
struct AnyDecodable: Decodable {
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { return }
        if (try? c.decode(Bool.self)) != nil { return }
        if (try? c.decode(Double.self)) != nil { return }
        if (try? c.decode(String.self)) != nil { return }
        if (try? c.decode([AnyDecodable].self)) != nil { return }
        _ = try? c.decode([String: AnyDecodable].self)
    }
}
