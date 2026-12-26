import HudsonTerminal
import Testing

private final class Client {}

@Test func onlyTheFirstAppearanceMayStartAClient() throws {
    var slot = HudTerminalLifecycle<Client>()
    #expect(slot.acceptsFocus)
    let initial = slot.start(automatically: true, makeChild: Client.init)
    let first = try #require(initial)
    #expect(slot.start(automatically: true, makeChild: Client.init) == nil)
    #expect(slot.start(automatically: false, makeChild: Client.init) == nil)
    #expect(slot.child === first)
    slot.didExit(first, message: "Exited")
    #expect(slot.exitMessage == "Exited")
    #expect(!slot.acceptsFocus)
    #expect(slot.start(automatically: true, makeChild: Client.init) == nil)
    let restarted = slot.start(automatically: false, makeChild: Client.init)
    let next = try #require(restarted)
    slot.didExit(first, message: "Stale")
    #expect(slot.child === next)
    #expect(slot.exitMessage == nil)
    #expect(slot.close() === next)
    slot.didExit(next, message: "Closed")
    #expect(slot.close() == nil)
    #expect(slot.exitMessage == nil)
    #expect(!slot.acceptsFocus)
    #expect(slot.start(automatically: false, makeChild: Client.init) == nil)
}

@Test func restoredShellRequiresAnExplicitStart() {
    var slot = HudTerminalLifecycle<Client>(restoringLocalShell: true)
    #expect(slot.previousShellEnded)
    #expect(!slot.acceptsFocus)
    #expect(slot.start(automatically: true, makeChild: Client.init) == nil)
    #expect(slot.start(automatically: false, makeChild: Client.init) != nil)
    #expect(!slot.previousShellEnded)
    #expect(slot.acceptsFocus)
}
