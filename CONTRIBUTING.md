# Designing Star

Star is a composable environment for agent-led software development. People, agents, and scripts use it to track work, run coding agents, and inspect what happened.

This file is the single source of Star's product design principles. Use it to decide which features to build and how they should behave. Cite the relevant section when recording a decision elsewhere.

## What belongs in Star?

Start with a real task and the simplest way to do it with the tools callers already have. Use these questions to judge what Star would add.

1. Which decisions can the caller make up front, and what work can Star then perform mechanically?
2. Could someone following a different workflow discover and use the same operation without the skill that inspired it?
3. How much less would callers need to learn, implement, or coordinate themselves?
4. What state needs to survive across calls, sessions, or environments?
5. Which shared resources or facts can Star track more reliably than callers working across tools or sessions?
6. What evidence would be hard to recover later unless Star recorded it as the work happened?
7. If we removed this capability, would the complexity disappear or would each caller have to recreate it?

Weigh the answers together. Choose the smallest operation that gives callers a clear, observable benefit. If the existing tools handle the task just as well, leave it with them.

Git can create a worktree in one command. Star tracks which sessions use each worktree it manages. If a review session outlives the session that created the worktree, Star can defer cleanup until the last session closes and then check Git for work to preserve.

## Keep decisions with the caller

Support different reasonable responses to the same facts. Show which prerequisites remain unfinished. One agent might wait. Another might start writing tests and mark the dependent ticket in progress. Changing its status should require no override.

Enforce technical requirements, protect data and shared resources, and honor explicit limits.

When simplifying an interface, name the reasonable tasks a constraint might affect. Keep each one possible without a workaround. Prefer constraints that spare callers a decision, a check, or a piece of bookkeeping. A stable ticket number lets callers add a prerequisite to an earlier ticket without renumbering tickets or repairing references.

## Make adoption reversible

Design each capability for someone using it alone. A team can maintain a ticket graph without running an agent. An agent can take a one-off assignment without a ticket. Local work can continue while the Hub is offline.

Let callers combine operations in any order their inputs allow. If one operation must precede another, name the resource, permission, or condition the second operation needs and check it directly. A caller can dispatch an agent before creating a ticket graph. Finishing a turn leaves ticket status unchanged.

If the caller stops using one capability, keep the others usable and the work already produced accessible.

## Give each operation only the inputs it needs

For each proposed CLI option or SDK field, ask whether callers would still need it to perform the operation if Star kept no history. A dispatch needs a task and an execution target. It can run without a ticket number, a role label, or a separate step to set the current task.

Give each decision one clear place in the interface. Check how a new input interacts with existing options and defaults, including which choice wins when two overlap. Reuse existing archive settings and make clear which records they cover.

## Keep observation independent of execution

Make the history as complete as ordinary use and the caller's settings allow. Each operation contributes its own evidence without requiring callers to maintain shared task metadata. Report gaps separately from the outcome of the work.

Keep the decision to archive a record separate from its delivery. If the Hub is unreachable, let work continue and retry records queued for that Hub. A later change in settings must leave earlier local-only history on the machine.

The lead agent and its subagents carry out the task without reading the Hub, directly or through another tool. Independent consumers study the archive outside the task.

Keep handoffs explicit. If one agent runs a check and another takes over, the first reports the result to the caller. The caller decides which findings or files to pass on. Archiving both turns gives future readers the history without opening another channel between the agents.

## Keep the caller in control of model input

By default, pass the caller's prompt to the harness unchanged. A ticket number in the prompt gives Star no reason to fetch the ticket or include its contents.

Any proposal for Star to add content to a model's context needs a concrete justification. Explain what the task requires, why an explicit lookup would fall short, and exactly what Star would add and when. Keep any additions distinguishable from the caller's original input.

## Record what each operation establishes

Start recording when Star accepts work. Preserve failures and partial results. A rejected request or a read of existing records creates no work history.

Give each fact one authoritative source. Capture the inputs that shaped the operation, its outcome, and any known source, time, and revision. A CLI call and its SDK equivalent should leave the same evidence. Keep credentials, raw command lines, and environment dumps out of these operation records.

Preserve the direct relationships Star can establish. Send a relationship to a Hub only when both records may go there. If a turn changed a ticket, record the source of that change. Who was assigned the ticket remains a separate question. Shared directories, nearby timestamps, and mentions in a prompt give readers clues. Leave the interpretation to them.

Distinguish what Star observed, what a caller declared, and what Star computed. Keep a link in a ticket as part of its text. Following the link or saving the target requires a purpose of its own.

The Hub collects, displays, and exports evidence. Preserve the original harness reports, including gaps and differences in meaning. A missing token count stays unknown. Independent consumers choose the questions, comparisons, and methods of analysis.

## Keep the Hub archive append-only

Star nodes can append facts to the Hub archive. They cannot rewrite or delete archived facts. A node must be able to retry a submission without reading the archive or creating a duplicate.

Decide which observations future readers need to reconstruct and which only describe current conditions. When a turn finishes, keep the earlier report that it was running. The Hub can update its current view and indexes as reports arrive. A late report must never make a completed turn appear to be running again.
