import type { ChatGPTError } from "@semantic-explorer/chatgpt/errors"
import { cn } from "cn"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button, buttonVariants } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"

import { pageTitle } from "./page-title"
import { useActions, usePanel } from "./panel-context"
import { errorActionsNow, errorCopy } from "./status"
import type { PanelStatus } from "./status"
import { StopSpinner } from "./tree-row"

// An error's actions sit side by side, filled beside outlined. A filled button paints inside its
// transparent border by default, which makes it look 2 px shorter than an outlined one of the same
// height; painting under the border too makes the pair read as one height.
const ACTION = "bg-clip-border"

/** The user's rule for the controls that move things on: 44 px tall, with 16 px labels. */
export const PRIMARY = "h-11 px-4 text-base"

const SignInNotice = () => {
  const { signIn } = useActions()

  return (
    <>
      <EmptyHeader>
        <EmptyTitle className="text-lg">See any page as an outline</EmptyTitle>
        <EmptyDescription className="space-y-2 text-base">
          <p>
            Each section opens into its main points. Click any line to jump to that part of the
            page.
          </p>
          <p>
            Sign in with ChatGPT to outline pages; each outline counts toward your plan’s usage.
          </p>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button className={PRIMARY} data-osz-action="sign-in" onClick={() => signIn(false)}>
          Sign in with ChatGPT
        </Button>
      </EmptyContent>
    </>
  )
}

/** The page's own title, at the head of whatever the panel shows about the page. */
export const PageTitle = () => {
  const title = usePanel((state) => (state.page.state === "extracted" ? state.page.title : ""))
  const shown = pageTitle(title)
  return shown === "" ? null : (
    <h1 className="pr-4 pl-9.5 text-lg leading-7 font-semibold text-balance">{shown}</h1>
  )
}

// Where a notice sits: at the column a page's title takes in the tree (8 px of gutter, the dot's
// 24 px slot, and the 6 px gap), or, under a page's node in the tree, at the text column.
const PLACE =
  "notice py-2 pr-4 pl-9.5 in-[[role=tree]]:py-1 in-[[role=tree]]:pr-2 in-[[role=tree]]:pl-7.5"

/** Shows progress and failures even when an existing account is signing in again. */
export const SignInStatusNotice = () => {
  const attempt = usePanel((state) => state.signIn)
  if (attempt.phase === "pending") {
    return <p className="text-muted-foreground px-4">Finish signing in in the tab that opened.</p>
  }
  return attempt.phase === "failed" ? (
    <p className="text-destructive px-4" role="alert">
      {attempt.error.message}
    </p>
  ) : null
}

/**
 * An error and the way out of it: a few words for what happened, a line that adds to them, and
 * one or two controls named for where they lead. The retry control retries just the failed work.
 */
export const ErrorNotice = ({
  error,
  retry,
  retryAction = "retry",
}: {
  readonly error: ChatGPTError
  readonly retry: () => void
  readonly retryAction?: "retry" | "retry-compact" | "retry-explore" | "retry-related"
}) => {
  const { signIn } = useActions()
  const canCallModels = usePanel(
    (state) => state.account.state === "signed-in" && state.account.canCallModels
  )
  const offered = errorActionsNow(error, canCallModels)
  const copy = errorCopy(error)

  return (
    <div className="space-y-2">
      {/* A run the reader paused is not a failure, and is not marked as one. */}
      <Alert className="text-base" variant={error.kind === "cancelled" ? "default" : "destructive"}>
        <AlertTitle>{copy.headline}</AlertTitle>
        <AlertDescription className="text-base">
          <p>{copy.detail}</p>
        </AlertDescription>
      </Alert>
      <div className="flex flex-wrap gap-2">
        {offered.usageURL === null ? null : (
          <a
            className={cn(buttonVariants({ size: "lg" }), ACTION)}
            href={offered.usageURL}
            rel="noreferrer"
            target="_blank"
          >
            Open ChatGPT usage
          </a>
        )}
        {offered.signIn ? (
          // When the API itself says plan usage is not permitted, the stored consent is not to be
          // believed, so this sign-in asks for it again.
          <Button
            className={ACTION}
            data-osz-action="sign-in"
            onClick={() => signIn(error.kind === "not-permitted")}
            size="lg"
          >
            Sign in again
          </Button>
        ) : null}
        {offered.retry ? (
          <Button
            className={ACTION}
            data-osz-action={retryAction}
            onClick={retry}
            size="lg"
            variant={offered.usageURL === null ? "default" : "outline"}
          >
            {copy.retryLabel}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

const RestrictedNotice = () => {
  const reason = usePanel((state) =>
    state.page.state === "restricted" ? state.page.reason : undefined
  )
  if (reason === "closed") {
    return <p className="text-muted-foreground">This tab was closed.</p>
  }
  if (reason === "discarded") {
    return <p className="text-muted-foreground">Activate this tab to read it again.</p>
  }
  return (
    <p className="text-muted-foreground">
      This page cannot be read. Browser pages, the Chrome Web Store and the PDF viewer are closed to
      extensions.
    </p>
  )
}

// The outline waits for the page; hovering the spinner reveals Stop.
const WaitingNotice = () => {
  const check = usePanel((state) => state.page.state === "waiting" && state.page.reason === "check")
  const { stop } = useActions()
  return (
    <p className="text-muted-foreground flex items-center gap-1.5">
      <StopSpinner action="stop" onClick={stop} />
      {check ? "Waiting for the site’s check to pass…" : "Waiting for the page to load…"}
    </p>
  )
}

/**
 * What the panel has to say about its status: an explanation, and the control that moves things
 * on. `ready` needs no words; the outline is the message. Nor does `idle`: the page's node is
 * closed, and going into it outlines it.
 */
export const Notice = ({
  error,
  status,
}: {
  readonly status: PanelStatus
  readonly error: ChatGPTError | null
}) => {
  const { retry } = useActions()
  // A finished outline is its own message, and reading/outlining progress is shown in the header.
  if (
    status === "ready" ||
    status === "outlining" ||
    status === "extracting" ||
    status === "idle"
  ) {
    return null
  }
  if (status === "error") {
    return error === null ? null : (
      <section className={PLACE}>
        <ErrorNotice error={error} retry={retry} />
      </section>
    )
  }

  // Signing in is the panel's whole message, centred; everything else is a line of the page's node.
  if (status === "signed-out") {
    return (
      <section className="notice">
        <Empty className="p-4 text-base">
          <SignInNotice />
        </Empty>
      </section>
    )
  }

  return (
    <section className={cn(PLACE, "flex flex-col items-start gap-3")}>
      {status === "waiting" ? <WaitingNotice /> : null}
      {/* A page with no text is not a failure, so its way on is not the loud control. */}
      {status === "empty" ? (
        <>
          <p className="text-muted-foreground">This page has no text to outline.</p>
          <Button className={PRIMARY} data-osz-action="retry" onClick={retry} variant="outline">
            Try again
          </Button>
        </>
      ) : null}
      {status === "restricted" ? <RestrictedNotice /> : null}
    </section>
  )
}
