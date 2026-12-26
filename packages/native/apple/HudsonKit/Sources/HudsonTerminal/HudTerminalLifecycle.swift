/// One terminal slot, independent of view lifetime. Keep this value with the
/// session, never with a transient view. The child is the local PTY or client,
/// not the remote session to which a client may be attached.
public struct HudTerminalLifecycle<Child: AnyObject> {
    private enum Phase {
        case pending, restoredShell, running(Child), stopped(String), closed
    }

    private var phase: Phase

    /// A saved local shell has no process to reconnect to. A fresh slot or
    /// a client for a known external session can start on first appearance.
    public init(restoringLocalShell: Bool = false) {
        phase = restoringLocalShell ? .restoredShell : .pending
    }

    public var child: Child? {
        if case .running(let child) = phase { return child }
        return nil
    }

    public var acceptsFocus: Bool {
        switch phase {
        case .pending, .running: true
        case .restoredShell, .stopped, .closed: false
        }
    }

    public var previousShellEnded: Bool {
        if case .restoredShell = phase { return true }
        return false
    }

    public var exitMessage: String? {
        if case .stopped(let message) = phase { return message }
        return nil
    }

    /// Register the child before connecting callbacks. Repeated appearances
    /// cannot restart a stopped process, and close is final for this slot.
    public mutating func start(automatically: Bool, makeChild: () -> Child) -> Child? {
        switch phase {
        case .pending: break
        case .restoredShell, .stopped:
            guard !automatically else { return nil }
        case .running, .closed: return nil
        }
        let child = makeChild()
        phase = .running(child)
        return child
    }

    /// Ignore delayed completion or startup failures from a replaced child.
    public mutating func didExit(_ child: Child, message: String) {
        guard self.child === child else { return }
        phase = .stopped(message)
    }

    /// Retire callbacks before returning the one child the host should stop.
    public mutating func close() -> Child? {
        let retiring = child
        phase = .closed
        return retiring
    }
}
