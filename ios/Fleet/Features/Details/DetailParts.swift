import SwiftUI

/// A titled block of the details drawer: small uppercase heading, rows divided by hairlines.
struct DetailSection<Content: View>: View {
    var title: String
    @ViewBuilder var content: Content
    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title.uppercased())
                .font(.system(size: 11, weight: .semibold)).tracking(0.8)
                .foregroundStyle(Theme.dimmer)
                .padding(.top, 10).padding(.bottom, 2)
            Group(subviews: content) { rows in
                ForEach(Array(rows.enumerated()), id: \.offset) { i, row in
                    if i > 0 { Theme.border.opacity(0.6).frame(height: 0.5) }
                    row
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
    }
}

/// The web's outline button (size sm): icon + word.
struct OutlineButton: View {
    var title: String
    var systemImage: String
    var action: () -> Void
    init(_ title: String, systemImage: String, action: @escaping () -> Void) {
        self.title = title
        self.systemImage = systemImage
        self.action = action
    }
    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: systemImage).font(.caption.weight(.semibold))
                Text(title).font(.subheadline.weight(.medium))
            }
            .padding(.horizontal, 10).frame(height: 32)
            .foregroundStyle(Theme.foreground)
            .background(Theme.background, in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.input, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }
}

/// Snooze presets (each with the time it lands on), a custom time, and Unsnooze when snoozed
/// (web: components/session/SnoozePicker.tsx, lib/snooze.ts).
struct SnoozePicker: View {
    var session: Session
    var onDone: (Bool) -> Void
    @Environment(AppModel.self) private var app
    @State private var now = Date()
    @State private var custom: Date = SnoozePicker.presets(Date()).first { $0.id == "tomorrow" }?.until ?? Date().addingTimeInterval(86_400)
    @State private var busy: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if session.isSnoozed, let until = session.snooze?.until {
                HStack(spacing: 8) {
                    Text("Snoozed until \(Self.time(Date(timeIntervalSince1970: until / 1000), now: now))")
                        .font(.caption).foregroundStyle(Theme.mutedForeground).lineLimit(1)
                    Spacer()
                    OutlineButton(busy == "clear" ? "…" : "Unsnooze", systemImage: "alarm.waves.left.and.right") {
                        Task { await run("clear", nil) }
                    }
                    .disabled(busy != nil)
                }
                .padding(.horizontal, 4).padding(.bottom, 2)
            }
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 4), GridItem(.flexible(), spacing: 4)], spacing: 4) {
                ForEach(Self.presets(now), id: \.id) { p in
                    Button { Task { await run(p.id, p.until) } } label: {
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 4) {
                                if busy == p.id { ProgressView().controlSize(.mini) }
                                Text(p.label).font(.subheadline).foregroundStyle(Theme.foreground)
                            }
                            Text(Self.time(p.until, now: now)).font(.caption2).monospacedDigit().foregroundStyle(Theme.dimmer)
                        }
                        .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                        .padding(.horizontal, 8).padding(.vertical, 2)
                        .background(Theme.muted.opacity(0.5), in: RoundedRectangle(cornerRadius: 7))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy != nil)
                }
            }
            Theme.border.frame(height: 0.5).padding(.vertical, 2)
            HStack(spacing: 6) {
                DatePicker("Snooze until", selection: $custom, in: now..., displayedComponents: [.date, .hourAndMinute])
                    .labelsHidden()
                Spacer(minLength: 0)
                OutlineButton(busy == "custom" ? "…" : "Snooze", systemImage: "alarm") { Task { await run("custom", custom) } }
                    .disabled(busy != nil || custom <= now)
            }
        }
        .padding(8)
        .background(Theme.card.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.border, lineWidth: 1))
    }

    private func run(_ key: String, _ until: Date?) async {
        guard busy == nil, let c = app.client else { return }
        busy = key
        defer { busy = nil }
        do {
            try await c.snooze(session, until: until.map { $0.timeIntervalSince1970 * 1000 })
            if let until {
                app.show("Snoozed until \(Self.time(until, now: Date()))", "It keeps running; it comes back to the list then")
            } else {
                app.show("Unsnoozed")
            }
            await app.refresh()
            onDone(until != nil)
        } catch {
            app.show("Snooze failed", error.localizedDescription, error: true)
        }
    }

    struct Preset { var id: String; var label: String; var until: Date }

    static func presets(_ now: Date) -> [Preset] {
        let cal = Calendar.current
        func at(_ days: Int, _ hour: Int) -> Date {
            let d = cal.date(byAdding: .day, value: days, to: now)!
            return cal.date(bySettingHour: hour, minute: 0, second: 0, of: d)!
        }
        var out = [Preset(id: "1h", label: "1 hour", until: now.addingTimeInterval(3600)),
                   Preset(id: "4h", label: "4 hours", until: now.addingTimeInterval(4 * 3600))]
        if cal.component(.hour, from: now) < 17 { out.append(Preset(id: "evening", label: "This evening", until: at(0, 18))) }
        out.append(Preset(id: "tomorrow", label: "Tomorrow morning", until: at(1, 9)))
        out.append(Preset(id: "1d", label: "1 day", until: now.addingTimeInterval(86_400)))
        let dow = cal.component(.weekday, from: now) - 1   // 0 = Sunday, as JS getDay
        let toMonday = (8 - dow) % 7
        out.append(Preset(id: "week", label: "Next week", until: at(toMonday == 0 ? 7 : toMonday, 9)))
        return out
    }

    /// "14:30" today, "tomorrow 9:00", "Fri 9:00" within the week, else "20.11. 9:00".
    static func time(_ d: Date, now: Date) -> String {
        let cal = Calendar.current
        let hm = "\(cal.component(.hour, from: d)):" + String(format: "%02d", cal.component(.minute, from: d))
        let days = cal.dateComponents([.day], from: cal.startOfDay(for: now), to: cal.startOfDay(for: d)).day ?? 0
        if days == 0 { return hm }
        if days == 1 { return "tomorrow \(hm)" }
        if days > 1 && days < 7 { return "\(cal.shortWeekdaySymbols[cal.component(.weekday, from: d) - 1]) \(hm)" }
        return "\(cal.component(.day, from: d)).\(cal.component(.month, from: d)). \(hm)"
    }
}

/// The app's toasts (AppModel.show), bottom centre.
struct ToastView: View {
    var toast: AppModel.Toast
    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            if toast.loading {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: toast.error ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(toast.error ? Theme.destructive : Theme.busy)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(toast.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.foreground)
                if let d = toast.detail { Text(d).font(.caption).foregroundStyle(Theme.mutedForeground).lineLimit(2) }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(Theme.popover, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.border, lineWidth: 1))
        .shadow(color: .black.opacity(0.25), radius: 12, y: 4)
        .padding(.horizontal, 16)
    }
}
