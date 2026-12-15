-- Contract step of the UL-293 guard (see 20261213062235_board_positions): a card move (UL-295)
-- writes its own key, and the UPDATE trigger would replace a computed key that happens to equal
-- the old one with the end of the target column. The INSERT trigger stays until no running
-- release predates UL-293.
DROP TRIGGER "tasks_fill_position_on_move" ON "tasks";
