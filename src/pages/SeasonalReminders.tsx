import { Link } from 'react-router-dom'
import { useSeasonalMessages, SEASONAL_CATEGORIES } from '@/hooks/useSeasonalMessages'

export default function SeasonalReminders() {
  const { data: messages, isLoading, error } = useSeasonalMessages()

  return (
    <div>
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
        <h2 className="text-2xl font-bold text-gray-800">Seasonal Reminders</h2>
        <Link
          to="/seasonal-reminders/new"
          className="inline-flex items-center justify-center bg-brand-green text-white px-4 py-2 rounded-md font-medium hover:bg-brand-accent transition-colors"
        >
          + Create Template
        </Link>
      </div>

      <p id="send-unavailable" className="mb-4 text-sm text-gray-600">
        <strong className="font-semibold">Email sending isn't set up yet</strong>
        . You can write and edit templates now; sending will be added later.
      </p>

      {isLoading && (
        <div className="flex justify-center py-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-green" />
        </div>
      )}

      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded mb-4">
          Failed to load messages: {error.message}
        </div>
      )}

      {messages && messages.length === 0 && (
        <div className="text-center py-12 text-gray-500">
          No seasonal templates yet. Create your first one!
        </div>
      )}

      {messages && messages.length > 0 && (
        <div className="space-y-3">
          {messages.map((msg) => {
            const catLabel = SEASONAL_CATEGORIES.find(c => c.value === msg.category)?.label ?? msg.category
            return (
              <div
                key={msg.id}
                className="rounded-lg shadow-sm border border-green-200 p-4"
                style={{ backgroundColor: '#c0efbf' }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 mb-1">
                      <h3 className="font-semibold text-gray-800">{msg.name}</h3>
                      <span className="text-xs px-2 py-0.5 rounded-full bg-green-200 text-green-800 font-medium">
                        {catLabel}
                      </span>
                    </div>
                    <p className="text-sm text-gray-700 font-medium">{msg.subject}</p>
                    <p className="text-xs text-gray-500 mt-1 line-clamp-2">{msg.body}</p>
                    {msg.created_at && (
                      <p className="text-xs text-gray-400 mt-2">
                        Created: {new Date(msg.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-col gap-2 flex-shrink-0">
                    <Link
                      to={`/seasonal-reminders/${msg.id}/edit`}
                      className="text-xs text-brand-green hover:text-brand-accent font-medium"
                    >
                      Edit
                    </Link>
                    <button
                      type="button"
                      disabled
                      aria-describedby="send-unavailable"
                      title="Email sending isn't set up yet"
                      className="text-xs bg-gray-100 text-gray-500 px-3 py-1 rounded font-medium cursor-not-allowed"
                    >
                      Send (not available yet)
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
