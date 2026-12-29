import { useState } from 'react'
import { infomaniakMailUrl } from '@shared/provider'
import { api } from '@/app/store'
import { Button } from '@/components/ui/button'
import content from '@/content.json'

/** Aggiunta di Infomaniak: se dopo l'accesso non compare la posta, si incolla il suo indirizzo con l'id. */
export default function MailUrlForm() {
  const [text, setText] = useState('')
  const url = infomaniakMailUrl(text)
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (url) api.openMailUrl(url)
      }}
    >
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label={content.add.mailUrl}
        placeholder={content.add.mailUrl}
        className="h-7 w-[420px] rounded-md border border-input bg-sidebar px-2.5 text-xs text-foreground outline-none select-text focus:border-primary"
      />
      <Button type="submit" size="sm" disabled={!url}>
        {content.add.openMailUrl}
      </Button>
    </form>
  )
}
