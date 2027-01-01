// This label is for rendering only. Neither a fallback label nor a missing
// handle is a search term, and a profile never borrows an email or subject.
export function profileName(user) {
  return user?.display_name?.trim() || user?.username?.trim() || 'User';
}

export function filterStudents(students, query) {
  const term = query.trim().toLowerCase();
  if (!term) return students;
  return students.filter(({ display_name, username }) =>
    display_name?.toLowerCase().includes(term) || username?.toLowerCase().includes(term));
}
