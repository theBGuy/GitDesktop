- **Git hooks** never write through a link, so a script a hook links to
  elsewhere stays as it is: **Enable** and **Disable** on a linked hook say it
  is a link, and so does **Save** when the active hook is one. Deleting a hook
  removes a copy that is a link and leaves a file it points to elsewhere, a link
  that points nowhere is cleared along with the hook's other copy, and a delete
  that can't finish says which file stayed and why.
